#ifndef UWS_HTTPPARSER_H
#define UWS_HTTPPARSER_H

// todo: HttpParser is in need of a few clean-ups and refactorings

/* The HTTP parser is an independent module subject to unit testing / fuzz testing */

#include <string>
#include <cstring>
#include <algorithm>
#include <climits>
#include <string_view>
#include <optional>
#include <map>
#include "MoveOnlyFunction.h"
#include "ChunkedEncoding.h"

#include "BloomFilter.h"
#include "ProxyParser.h"
#include "QueryParser.h"
#include "HttpErrors.h"

namespace uWS {

/* We require at least this much post padding */
static const unsigned int MINIMUM_HTTP_POST_PADDING = 32;
static void *FULLPTR = (void *)~(uintptr_t)0;

#ifndef UWS_HTTP_MAX_HEADERS_COUNT
#define UWS_HTTP_MAX_HEADERS_COUNT 100
#endif

struct HttpRequest {

    friend struct HttpParser;

private:
    struct Header {
        std::string_view key, value;
    } headers[UWS_HTTP_MAX_HEADERS_COUNT];
    unsigned int querySeparator;
    bool didYield;
    BloomFilter bf;
    std::string queryValue;
    std::string methodValue;
    std::pair<int, std::string_view *> currentParameters;
    std::map<std::string, unsigned short, std::less<>> *currentParameterOffsets = nullptr;

public:

    bool getYield() {
        return didYield;
    }

    /* Iteration over headers (key, value) */
    struct HeaderIterator {
        Header *ptr;

        bool operator!=(const HeaderIterator &other) const {
            /* Comparison with end is a special case */
            if (ptr != other.ptr) {
                return other.ptr || ptr->key.length();
            }
            return false;
        }

        HeaderIterator &operator++() {
            ptr++;
            return *this;
        }

        std::pair<std::string_view, std::string_view> operator*() const {
            return {ptr->key, ptr->value};
        }
    };

    HeaderIterator begin() {
        return {headers + 1};
    }

    HeaderIterator end() {
        return {nullptr};
    }

    /* If you do not want to handle this route */
    void setYield(bool yield) {
        didYield = yield;
    }

    std::string_view getHeader(std::string_view lowerCasedHeader) {
        if (bf.mightHave(lowerCasedHeader)) {
            for (Header *h = headers; (++h)->key.length(); ) {
                if (h->key.length() == lowerCasedHeader.length() && !strncmp(h->key.data(), lowerCasedHeader.data(), lowerCasedHeader.length())) {
                    return h->value;
                }
            }
        }
        return std::string_view(nullptr, 0);
    }

    std::string_view getUrl() {
        return std::string_view(headers->value.data(), querySeparator);
    }

    std::string_view getFullUrl() {
        return std::string_view(headers->value.data(), headers->value.length());
    }

    /* Hack: this should be getMethod */
    std::string_view getCaseSensitiveMethod() {
        return std::string_view(headers->key.data(), headers->key.length());
    }

    std::string_view getMethod() {
        /* Compatibility hack: lower case method (todo: remove when major version bumps) */
        methodValue.assign(headers->key.data(), headers->key.length());
        for (unsigned int i = 0; i < methodValue.length(); i++) {
            methodValue[i] |= 32;
        }

        return methodValue;
    }

    /* Returns the raw querystring as a whole, still encoded */
    std::string_view getQuery() {
        if (querySeparator < headers->value.length()) {
            /* Strip the initial ? */
            return std::string_view(headers->value.data() + querySeparator + 1, headers->value.length() - querySeparator - 1);
        } else {
            return std::string_view(nullptr, 0);
        }
    }

    /* Finds and decodes the URI component. */
    std::string_view getQuery(std::string_view key) {
        /* Raw querystring including initial '?' sign */
        std::string_view queryString = std::string_view(headers->value.data() + querySeparator, headers->value.length() - querySeparator);

        return getDecodedQueryValue(key, queryString, queryValue);
    }

    void setParameters(std::pair<int, std::string_view *> parameters) {
        currentParameters = parameters;
    }

    void setParameterOffsets(std::map<std::string, unsigned short, std::less<>> *offsets) {
        currentParameterOffsets = offsets;
    }

    std::string_view getParameter(std::string_view name) {
        if (!currentParameterOffsets) {
            return {nullptr, 0};
        }
        auto it = currentParameterOffsets->find(name);
        if (it == currentParameterOffsets->end()) {
            return {nullptr, 0};
        }
        return getParameter(it->second);
    }

    std::string_view getParameter(unsigned short index) {
        if (currentParameters.first < (int) index) {
            return {};
        } else {
            return currentParameters.second[index];
        }
    }

};

struct HttpParser {

private:
    std::string fallback;
    /* The lower 60 bits hold the size; the four highest bits are reserved for chunked encoding parsing state. */
    uint64_t remainingStreamingBytes = 0;
    ChunkLine chunkLine;

    /* Cap on the trailer section, excluding the empty line that ends it */
    static constexpr unsigned int MAX_TRAILER_BYTES = 16 * 1024;

    /* Tracks the trailer section, which can be split at any byte. Must be reset for every request. */
    struct Trailer {
        enum Position : unsigned char {
            LINE_START,
            LINE,
            LINE_CR,
            FINAL_CR
        } position = LINE_START;
        unsigned int bytes = 0;
    } trailer;

    /* Consumes and discards *( field-line CRLF ) CRLF. Returns true once complete, which clears
     * remainingStreamingBytes. Otherwise we need more data, or remainingStreamingBytes is STATE_IS_ERROR. */
    bool consumeChunkedTrailer(std::string_view &data) {
        while (data.length()) {
            unsigned char c = (unsigned char) data[0];
            data.remove_prefix(1);

            if (trailer.position == Trailer::FINAL_CR) {
                remainingStreamingBytes = c == '\n' ? 0 : STATE_IS_ERROR;
                return c == '\n';
            }

            /* The empty line ends the section */
            if (trailer.position == Trailer::LINE_START && c == '\r') {
                trailer.position = Trailer::FINAL_CR;
                continue;
            }

            /* CR and LF are only valid as a pair */
            if (((trailer.position == Trailer::LINE_CR) != (c == '\n')) || c == '\0' || ++trailer.bytes > MAX_TRAILER_BYTES) {
                remainingStreamingBytes = STATE_IS_ERROR;
                return false;
            }
            trailer.position = c == '\r' ? Trailer::LINE_CR : c == '\n' ? Trailer::LINE_START : Trailer::LINE;
        }
        return false;
    }

    /* Emits the chunks in data, and the final empty chunk once the whole body including its trailer section
     * is known to be valid. Advances data. Returns FULLPTR on parser error, or else what dataHandler returned.
     * If that is not user then we may be destructed already. */
    void *consumeChunkedBody(std::string_view &data, void *user, MoveOnlyFunction<void *(void *, std::string_view, uint64_t)> &dataHandler) {
        for (auto chunk : uWS::ChunkIterator(&data, &remainingStreamingBytes, &chunkLine)) {
            /* The remaining length is practically infinity */
            void *returnedUser = dataHandler(user, chunk, UINT64_MAX);
            if (returnedUser != user) {
                return returnedUser;
            }
        }
        if (remainingStreamingBytes == STATE_IS_TRAILER && consumeChunkedTrailer(data)) {
            return dataHandler(user, {}, 0);
        }
        return isParsingInvalidChunkedEncoding(remainingStreamingBytes) ? FULLPTR : user;
    }

    /* Returns UINT64_MAX on error. Maximum 999999999999999999 (18 digits) is allowed. */
    static uint64_t toUnsignedInteger(std::string_view str) {
        /* We assume at least 64-bit integer giving us safely 999999999999999999 (18 number of 9s) */
        if (str.length() > 18) {
            return UINT64_MAX;
        }

        uint64_t unsignedIntegerValue = 0;
        for (char c : str) {
            /* As long as the letter is 0-9 we cannot overflow. */
            if (c < '0' || c > '9') {
                return UINT64_MAX;
            }
            unsignedIntegerValue = unsignedIntegerValue * 10ull + ((unsigned int) c - (unsigned int) '0');
        }
        return unsignedIntegerValue;
    }
    
    static inline uint64_t hasLess(uint64_t x, uint64_t n) {
        return (((x)-~0ULL/255*(n))&~(x)&~0ULL/255*128);
    }

    static inline uint64_t hasMore(uint64_t x, uint64_t n) {
        return ((((x)+~0ULL/255*(127-(n)))|(x))&~0ULL/255*128);
    }

    /* RFC 9110 5.6.2. Tokens */
    /* Hyphen is not checked here as it is very common */
    static inline bool isUnlikelyFieldNameByte(unsigned char c)
    {
        /* Digits and 14 of the 15 non-alphanum characters (lacking hyphen) */
        return ((c == '~') | (c == '|') | (c == '`') | (c == '_') | (c == '^') | (c == '.') | (c == '+')
            | (c == '*') | (c == '!')) || ((c >= 48) & (c <= 57)) || ((c <= 39) & (c >= 35));
    }

    static inline bool isFieldNameByteFastLowercased(unsigned char &in) {
        /* Most common is lowercase alpha and hyphen */
        if (((in >= 97) & (in <= 122)) | (in == '-')) [[likely]] {
            return true;
        /* Second is upper case alpha */
        } else if ((in >= 65) & (in <= 90)) [[unlikely]] {
            in |= 32;
            return true;
        /* These are rarely used but still valid */
        } else if (isUnlikelyFieldNameByte(in)) [[unlikely]] {
            return true;
        }
        return false;
    }
    
    static inline void *consumeFieldName(char *p) {
        /* Best case fast path (particularly useful with clang) */
        while (true) {
            while ((*p >= 65) & (*p <= 90)) [[likely]] {
                *p |= 32;
                p++;
            }
            while (((*p >= 97) & (*p <= 122))) [[likely]] {
                p++;
            }
            if (*p == ':') {
                return (void *)p;
            }
            if (*p == '-') {
                p++;
            } else if (!((*p >= 65) & (*p <= 90))) {
                /* Exit fast path parsing */
                break;
            }
        }

        /* Generic */
        while (isFieldNameByteFastLowercased(*(unsigned char *)p)) {
            p++;
        }
        return (void *)p;
    }

    static inline bool isTokenByte(unsigned char c) {
        return isFieldNameByteFastLowercased(c);
    }

    static std::string_view trimWhitespace(std::string_view str) {
        while (str.length() && (str.front() == ' ' || str.front() == '\t')) {
            str.remove_prefix(1);
        }
        while (str.length() && (str.back() == ' ' || str.back() == '\t')) {
            str.remove_suffix(1);
        }
        return str;
    }

    static bool isChunkedCoding(std::string_view coding) {
        static constexpr std::string_view chunked = "chunked";
        return coding.length() == chunked.length() && std::equal(chunked.begin(), chunked.end(), coding.begin(), [](char a, char b) {
            return a == (b >= 'A' && b <= 'Z' ? b | 32 : b);
        });
    }

    /* RFC 9112 6.1 and 6.3. The final transfer coding must be chunked, applied once and without parameters. */
    static bool isValidTransferEncoding(std::string_view value) {
        bool chunked = false;

        while (true) {
            /* Find the end of this list element. Quoted parameter values can hold commas. */
            size_t length = 0;
            bool quoted = false;
            for (; length < value.length() && (quoted || value[length] != ','); length++) {
                if (value[length] == '"') {
                    quoted = !quoted;
                } else if (quoted && value[length] == '\\' && length + 1 < value.length()) {
                    length++;
                }
            }
            if (quoted) {
                return false;
            }

            /* Empty list elements are ignored (RFC 9110 5.6.1.2) */
            std::string_view element = trimWhitespace(value.substr(0, length));
            if (element.length()) {
                /* Nothing can follow chunked */
                if (chunked) {
                    return false;
                }
                std::string_view coding = trimWhitespace(element.substr(0, element.find(';')));
                chunked = isChunkedCoding(coding);
                if (chunked && coding.length() != element.length()) {
                    return false;
                }
            }

            if (length == value.length()) {
                return chunked;
            }
            value.remove_prefix(length + 1);
        }
    }

    /* RFC 9112 3.2. An invalid value must be rejected. The comma is valid in RFC 3986 but commonly
     * separates joined duplicates, so we deliberately reject it as well. */
    static bool isValidHost(std::string_view value) {
        for (unsigned char c : value) {
            if (c < 33 || c > 126 || c == ',' || c == '@' || c == '/' || c == '?' || c == '#' || c == '\\') {
                return false;
            }
        }
        return value.length();
    }

    /* Puts method as key, target as value and returns what follows the request line. Returns nullptr on
     * error, which sets err, or if more data is needed. Data is fenced by CR at end, which stops all scans. */
    static inline char *consumeRequestLine(char *data, char *end, HttpRequest::Header &header, unsigned int &err) {
        char *start = data;
        while (isTokenByte(*(unsigned char *)data)) data++;
        if (data == end) [[unlikely]] {
            return nullptr;
        }
        if (data == start || data[0] != ' ') [[unlikely]] {
            err = HTTP_ERROR_400_BAD_REQUEST;
            return nullptr;
        }
        header.key = {start, (size_t) (data - start)};
        data++;

        /* We only support origin-form */
        if (data == end) [[unlikely]] {
            return nullptr;
        }
        if (data[0] != '/') [[unlikely]] {
            err = HTTP_ERROR_400_BAD_REQUEST;
            return nullptr;
        }

        /* Scan for less than 33 or more than 126 */
        start = data;
        for (; true; data += 8) {
            uint64_t word;
            memcpy(&word, data, sizeof(uint64_t));
            if (hasLess(word, 33) | hasMore(word, 126)) {
                break;
            }
        }
        while (*(unsigned char *)data > 32 && *(unsigned char *)data < 127) data++;
        header.value = {start, (size_t) (data - start)};

        if (end - data >= 11 && memcmp(" HTTP/1.1\r\n", data, 11) == 0) [[likely]] {
            return data + 11;
        }

        /* Tell apart fragmented, malformed and well formed lines of another version */
        for (char expected : std::string_view(" HTTP/0.0\r\n")) {
            if (data == end) {
                return nullptr;
            }
            if (expected == '0' ? (data[0] < '0' || data[0] > '9') : data[0] != expected) {
                err = HTTP_ERROR_400_BAD_REQUEST;
                return nullptr;
            }
            data++;
        }
        err = HTTP_ERROR_505_HTTP_VERSION_NOT_SUPPORTED;
        return nullptr;
    }

    /* RFC 9110: 5.5 Field Values (TLDR; anything above 31 is allowed; htab (9) is also allowed)
     * Field values are usually constrained to the range of US-ASCII characters [...]
     * Field values containing CR, LF, or NUL characters are invalid and dangerous [...]
     * Field values containing other CTL characters are also invalid. */
    static inline void *tryConsumeFieldValue(char *p) {
        for (; true; p += 8) {
            uint64_t word;
            memcpy(&word, p, sizeof(uint64_t));
            if (hasLess(word, 32)) {
                while (*(unsigned char *)p > 31) p++;
                return (void *)p;
            }
        }
    }

    /* End is only used for the proxy parser. The HTTP parser recognizes "\ra" as invalid "\r\n" scan and breaks. */
    static unsigned int getHeaders(char *postPaddedBuffer, char *end, struct HttpRequest::Header *headers, void *reserved, unsigned int &err) {
        char *preliminaryKey, *preliminaryValue, *start = postPaddedBuffer;

        #ifdef UWS_WITH_PROXY
            /* ProxyParser is passed as reserved parameter */
            ProxyParser *pp = (ProxyParser *) reserved;

            /* Parse PROXY protocol */
            auto [done, offset] = pp->parse({postPaddedBuffer, (size_t) (end - postPaddedBuffer)});
            if (!done) {
                /* We do not reset the ProxyParser (on filure) since it is tied to this
                * connection, which is really only supposed to ever get one PROXY frame
                * anyways. We do however allow multiple PROXY frames to be sent (overwrites former). */
                return 0;
            } else {
                /* We have consumed this data so skip it */
                postPaddedBuffer += offset;
            }
        #else
            /* This one is unused */
            (void) reserved;
            (void) end;
        #endif

        /* It is critical for fallback buffering logic that we only return with success
         * if we managed to parse a complete HTTP request (minus data). Returning success
         * for PROXY means we can end up succeeding, yet leaving bytes in the fallback buffer
         * which is then removed, and our counters to flip due to overflow and we end up with a crash */

        /* The request line is different from the field names / field values */
        if (!(postPaddedBuffer = consumeRequestLine(postPaddedBuffer, end, headers[0], err))) {
            /* Error or fragmented */
            return 0;
        }
        headers++;

        for (unsigned int i = 1; i < UWS_HTTP_MAX_HEADERS_COUNT - 1; i++) {
            /* Lower case and consume the field name */
            preliminaryKey = postPaddedBuffer;
            postPaddedBuffer = (char *) consumeFieldName(postPaddedBuffer);
            headers->key = std::string_view(preliminaryKey, (size_t) (postPaddedBuffer - preliminaryKey));

            /* We should not accept whitespace between key and colon, so colon must foloow immediately */
            /* An empty name is invalid and would act as our end-of-headers sentinel, hiding what follows */
            if (postPaddedBuffer[0] != ':' || postPaddedBuffer == preliminaryKey) {
                /* If we stand at the end, we are fragmented */
                if (postPaddedBuffer == end) {
                    return 0;
                }
                /* Error: invalid chars in field name */
                err = HTTP_ERROR_400_BAD_REQUEST;
                return 0;
            }
            postPaddedBuffer++;

            preliminaryValue = postPaddedBuffer;
            /* The goal of this call is to find next "\r\n", or any invalid field value chars, fast */
            while (true) {
                postPaddedBuffer = (char *) tryConsumeFieldValue(postPaddedBuffer);
                /* If this is not CR then we caught some stinky invalid char on the way */
                if (postPaddedBuffer[0] != '\r') {
                    /* If TAB then keep searching */
                    if (postPaddedBuffer[0] == '\t') {
                        postPaddedBuffer++;
                        continue;
                    }
                    /* Error - invalid chars in field value */
                    err = HTTP_ERROR_400_BAD_REQUEST;
                    return 0;
                }
                break;
            }
            /* We fence end[0] with \r, followed by end[1] being something that is "not \n", to signify "not found".
                * This way we can have this one single check to see if we found \r\n WITHIN our allowed search space. */
            if (postPaddedBuffer[1] == '\n') {
                /* Store this header, it is valid */
                headers->value = std::string_view(preliminaryValue, (size_t) (postPaddedBuffer - preliminaryValue));
                postPaddedBuffer += 2;

                /* Trim trailing whitespace (SP, HTAB) */
                while (headers->value.length() && (unsigned char) headers->value.back() < 33) {
                    headers->value.remove_suffix(1);
                }

                /* Trim initial whitespace (SP, HTAB) */
                while (headers->value.length() && (unsigned char) headers->value.front() < 33) {
                    headers->value.remove_prefix(1);
                }
                
                headers++;

                /* We definitely have at least one header (or request line), so check if we are done */
                if (*postPaddedBuffer == '\r') {
                    if (postPaddedBuffer[1] == '\n') {
                        /* This cann take the very last header space */
                        headers->key = std::string_view(nullptr, 0);
                        return (unsigned int) ((postPaddedBuffer + 2) - start);
                    } else {
                        /* \r\n\r plus non-\n letter is malformed request, or simply out of search space */
                        if (postPaddedBuffer + 1 < end) {
                            err = HTTP_ERROR_400_BAD_REQUEST;
                        }
                        return 0;
                    }
                }
            } else {
                /* CR without LF is a malformed request, unless we are simply out of search space */
                if (postPaddedBuffer + 1 < end) {
                    err = HTTP_ERROR_400_BAD_REQUEST;
                }
                return 0;
            }
        }
        /* We ran out of header space, too large request */
        err = HTTP_ERROR_431_REQUEST_HEADER_FIELDS_TOO_LARGE;
        return 0;
    }

    /* This is the only caller of getHeaders and is thus the deepest part of the parser.
     * From here we return either [consumed, user] for "keep going",
      * or [consumed, nullptr] for "break; I am closed or upgraded to websocket"
      * or [whatever, fullptr] for "break and close me, I am a parser error!" */
    template <int CONSUME_MINIMALLY>
    std::pair<unsigned int, void *> fenceAndConsumePostPadded(char *data, unsigned int length, void *user, void *reserved, size_t maxHeaderSize, HttpRequest *req, MoveOnlyFunction<void *(void *, HttpRequest *)> &requestHandler, MoveOnlyFunction<void *(void *, std::string_view, uint64_t)> &dataHandler) {

        /* How much data we CONSUMED (to throw away) */
        unsigned int consumedTotal = 0;
        unsigned int err = 0;

        /* Fence two bytes past end of our buffer (buffer has post padded margins).
         * This is to always catch scan for \r but not for \r\n. */
        data[length] = '\r';
        data[length + 1] = 'a'; /* Anything that is not \n, to trigger "invalid request" */

        for (unsigned int consumed; length && (consumed = getHeaders(data, data + length, req->headers, reserved, err)); ) {
            data += consumed;
            length -= consumed;
            consumedTotal += consumed;

            /* Even if we could parse it, check for length here as well */
            if (consumed > maxHeaderSize) {
                return {HTTP_ERROR_431_REQUEST_HEADER_FIELDS_TOO_LARGE, FULLPTR};
            }

            /* Add all headers to bloom filter */
            req->bf.reset();
            for (HttpRequest::Header *h = req->headers; (++h)->key.length(); ) {
                if (req->bf.mightHave(h->key)) [[unlikely]] {
                    /* Host, Content-Length and Transfer-Encoding headers are not allowed twice */
                    if ((h->key == "host" || h->key == "content-length" || h->key == "transfer-encoding") && req->getHeader(h->key).data()) {
                        return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
                    }
                }
                req->bf.add(h->key);
            }
            
            /* Break if no (valid) host header */
            if (!isValidHost(req->getHeader("host"))) {
                return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
            }

            /* All framing is validated before the request handler is called.
            * The presence of a header is told by its data pointer; an empty value is different from nullptr.
            *
            * RFC 9112 6.3
            * If a message is received with both a Transfer-Encoding and a Content-Length header field,
            * the Transfer-Encoding overrides the Content-Length. Such a message might indicate an attempt
            * to perform request smuggling (Section 11.2) or response splitting (Section 11.1) and
            * ought to be handled as an error. */
            std::string_view transferEncodingString = req->getHeader("transfer-encoding");
            std::string_view contentLengthString = req->getHeader("content-length");
            if (transferEncodingString.data() && contentLengthString.data()) {
                /* Returning fullptr is the same as calling the errorHandler */
                /* We could be smart and set an error in the context along with this, to indicate what 
                 * http error response we might want to return */
                return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
            }

            /* RFC 9112 6.3
             * If a Transfer-Encoding header field is present in a request and the chunked transfer coding is not the
             * final encoding, the message body length cannot be determined reliably; the server MUST respond with the
             * 400 (Bad Request) status code and then close the connection. */
            if (transferEncodingString.data() && !isValidTransferEncoding(transferEncodingString)) {
                return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
            }

            uint64_t contentLength = 0;
            if (contentLengthString.data()) {
                contentLength = contentLengthString.length() ? toUnsignedInteger(contentLengthString) : UINT64_MAX;
                if (contentLength == UINT64_MAX) {
                    return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
                }
            }

            /* Parse query */
            const char *querySeparatorPtr = (const char *) memchr(req->headers->value.data(), '?', req->headers->value.length());
            req->querySeparator = (unsigned int) ((querySeparatorPtr ? querySeparatorPtr : req->headers->value.data() + req->headers->value.length()) - req->headers->value.data());

            /* If returned socket is not what we put in we need
             * to break here as we either have upgraded to
             * WebSockets or otherwise closed the socket. */
            void *returnedUser = requestHandler(user, req);
            if (returnedUser != user) {
                /* We are upgraded to WebSocket or otherwise broken */
                return {consumedTotal, returnedUser};
            }

            /* The rules at play here according to RFC 9112 for requests are essentially:
             * If both content-length and transfer-encoding then invalid message; rejected above.
             * If has transfer-encoding then it ends with chunked; anything else was rejected above.
             * If content-length then fixed length even if 0.
             * If none of the above then fixed length is 0. */
            if (transferEncodingString.data()) {

                remainingStreamingBytes = STATE_IS_CHUNKED;
                chunkLine = {};
                trailer = {};
                /* If consume minimally, we do not want to consume anything but we want to mark this as being chunked */
                if (!CONSUME_MINIMALLY) {
                    /* Go ahead and parse it */
                    std::string_view dataToConsume(data, length);
                    void *returnedUser = consumeChunkedBody(dataToConsume, user, dataHandler);
                    if (returnedUser == FULLPTR) {
                        return {HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
                    }
                    if (returnedUser != user) {
                        return {consumedTotal, returnedUser};
                    }
                    unsigned int consumed = (length - (unsigned int) dataToConsume.length());
                    data = (char *) dataToConsume.data();
                    length = (unsigned int) dataToConsume.length();
                    consumedTotal += consumed;
                }
            } else if (contentLengthString.data()) {
                remainingStreamingBytes = contentLength;

                if (!CONSUME_MINIMALLY) {
                    unsigned int emittable = (unsigned int) std::min<uint64_t>(remainingStreamingBytes, length);
                    void *returnedUser = dataHandler(user, std::string_view(data, emittable), remainingStreamingBytes - emittable);
                    if (returnedUser != user) {
                        return {consumedTotal, returnedUser};
                    }
                    remainingStreamingBytes -= emittable;

                    data += emittable;
                    length -= emittable;
                    consumedTotal += emittable;
                } else if (remainingStreamingBytes == 0) {
                    /* Content-Length: 0 whose headers arrived fragmented: emit the terminal empty chunk now,
                     * otherwise onData/collectBody never fires and the request idle-times-out. */
                    void *returnedUser = dataHandler(user, {}, 0);
                    if (returnedUser != user) {
                        return {consumedTotal, returnedUser};
                    }
                }
            } else {
                /* If we came here without a body; emit an empty data chunk to signal no data */
                void *returnedUser = dataHandler(user, {}, 0);
                if (returnedUser != user) {
                    return {consumedTotal, returnedUser};
                }
            }

            /* Consume minimally should break as easrly as possible */
            if (CONSUME_MINIMALLY) {
                break;
            }
        }
        /* Whenever we return FULLPTR, the interpretation of "consumed" should be the HttpError enum. */
        if (err) {
            return {err, FULLPTR};
        }
        return {consumedTotal, user};
    }

    /* Consumes a streaming body chunk (chunked transfer-encoding or content-length) while
     * remainingStreamingBytes is set. Advances data/length and returns a pair to propagate
     * to the caller, or nullopt to continue parsing. */
    std::optional<std::pair<unsigned int, void *>> consumeStreamingBody(char *&data, unsigned int &length, void *user, MoveOnlyFunction<void *(void *, std::string_view, uint64_t)> &dataHandler) {
        /* It's either chunked or with a content-length */
        if (isParsingChunkedEncoding(remainingStreamingBytes)) {
            std::string_view dataToConsume(data, length);
            void *returnedUser = consumeChunkedBody(dataToConsume, user, dataHandler);
            if (returnedUser == FULLPTR) {
                return std::pair<unsigned int, void *>{HTTP_ERROR_400_BAD_REQUEST, FULLPTR};
            }
            if (returnedUser != user) {
                return std::pair<unsigned int, void *>{0, returnedUser};
            }
            data = (char *) dataToConsume.data();
            length = (unsigned int) dataToConsume.length();
        } else {
            if (remainingStreamingBytes >= length) {
                void *returnedUser = dataHandler(user, std::string_view(data, length), remainingStreamingBytes - length);
                remainingStreamingBytes -= length;
                return std::pair<unsigned int, void *>{0, returnedUser};
            } else {
                void *returnedUser = dataHandler(user, std::string_view(data, remainingStreamingBytes), 0);

                data += (unsigned int) remainingStreamingBytes;
                length -= (unsigned int) remainingStreamingBytes;

                remainingStreamingBytes = 0;

                if (returnedUser != user) {
                    return std::pair<unsigned int, void *>{0, returnedUser};
                }
            }
        }
        return std::nullopt;
    }

public:
    /* Whether the last request was read in full and nothing of a next one has arrived. Not yet up to date
     * inside the request and data handlers. */
    bool isBetweenRequests() {
        return !remainingStreamingBytes && !fallback.length();
    }

    std::pair<unsigned int, void *> consumePostPadded(char *data, unsigned int length, void *user, void *reserved, size_t maxHeaderSize, MoveOnlyFunction<void *(void *, HttpRequest *)> &&requestHandler, MoveOnlyFunction<void *(void *, std::string_view, uint64_t)> &&dataHandler) {

        /* This resets BloomFilter by construction, but later we also reset it again.
         * Optimize this to skip resetting twice (req could be made global) */
        HttpRequest req;

        if (remainingStreamingBytes) {

            if (auto propagate = consumeStreamingBody(data, length, user, dataHandler)) {
                return *propagate;
            }

        } else if (fallback.length()) {
            unsigned int had = (unsigned int) fallback.length();

            size_t maxCopyDistance = std::min<size_t>(maxHeaderSize - fallback.length(), (size_t) length);

            /* We don't want fallback to be short string optimized, since we want to move it */
            fallback.reserve(fallback.length() + maxCopyDistance + std::max<unsigned int>(MINIMUM_HTTP_POST_PADDING, sizeof(std::string)));
            fallback.append(data, maxCopyDistance);

            // break here on break
            std::pair<unsigned int, void *> consumed = fenceAndConsumePostPadded<true>(fallback.data(), (unsigned int) fallback.length(), user, reserved, maxHeaderSize, &req, requestHandler, dataHandler);
            if (consumed.second != user) {
                return consumed;
            }

            if (consumed.first) {

                /* This logic assumes that we consumed everything in fallback buffer.
                 * This is critically important, as we will get an integer overflow in case
                 * of "had" being larger than what we consumed, and that we would drop data */
                fallback.clear();
                data += consumed.first - had;
                length -= consumed.first - had;

                if (remainingStreamingBytes) {
                    if (auto propagate = consumeStreamingBody(data, length, user, dataHandler)) {
                        return *propagate;
                    }
                }

            } else {
                if (fallback.length() == maxHeaderSize) {
                    return {HTTP_ERROR_431_REQUEST_HEADER_FIELDS_TOO_LARGE, FULLPTR};
                }
                return {0, user};
            }
        }

        std::pair<unsigned int, void *> consumed = fenceAndConsumePostPadded<false>(data, length, user, reserved, maxHeaderSize, &req, requestHandler, dataHandler);
        if (consumed.second != user) {
            return consumed;
        }

        data += consumed.first;
        length -= consumed.first;

        if (length) {
            if (length < maxHeaderSize) {
                fallback.append(data, length);
            } else {
                return {HTTP_ERROR_431_REQUEST_HEADER_FIELDS_TOO_LARGE, FULLPTR};
            }
        }

        // added for now
        return {0, user};
    }
};

}

#endif // UWS_HTTPPARSER_H
