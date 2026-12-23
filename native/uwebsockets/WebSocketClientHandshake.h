#ifndef UWS_WEBSOCKETCLIENTHANDSHAKE_H
#define UWS_WEBSOCKETCLIENTHANDSHAKE_H

/* Client-side RFC 6455 handshake helpers (spec A.3b): build the outgoing GET upgrade request and parse
 * plus validate the incoming 101 response. Deliberately standalone - the response parser is NOT
 * HttpParser::getHeaders (which is request-shaped and mutates the buffer in place). This header only
 * understands a single HTTP/1.1 status line followed by headers; it is not a general HTTP client. */

#include <cstdint>
#include <cstring>
#include <cctype>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <openssl/rand.h>

#include "WebSocketHandshake.h"

namespace uWS {

struct WebSocketClientHandshake {

    /* --- small ASCII helpers (locale-independent) --- */

    static bool iequals(std::string_view a, std::string_view b) {
        if (a.length() != b.length()) {
            return false;
        }
        for (size_t i = 0; i < a.length(); i++) {
            if (tolower((unsigned char) a[i]) != tolower((unsigned char) b[i])) {
                return false;
            }
        }
        return true;
    }

    static std::string_view trim(std::string_view v) {
        while (v.length() && (v.front() == ' ' || v.front() == '\t')) {
            v.remove_prefix(1);
        }
        while (v.length() && (v.back() == ' ' || v.back() == '\t' || v.back() == '\r')) {
            v.remove_suffix(1);
        }
        return v;
    }

    /* Case-insensitive search for a comma/space separated token inside a header value. Used for the
     * "Upgrade: websocket" and "Connection: Upgrade" checks which may carry several tokens. */
    static bool hasToken(std::string_view value, std::string_view token) {
        size_t i = 0;
        while (i < value.length()) {
            /* Skip separators */
            while (i < value.length() && (value[i] == ',' || value[i] == ' ' || value[i] == '\t')) {
                i++;
            }
            size_t start = i;
            while (i < value.length() && value[i] != ',' && value[i] != ' ' && value[i] != '\t') {
                i++;
            }
            if (i > start && iequals(value.substr(start, i - start), token)) {
                return true;
            }
        }
        return false;
    }

    /* --- reserved request headers (users may not override these) --- */

    static bool isReservedHeader(std::string_view name) {
        static const char *reserved[] = {
            "host", "upgrade", "connection",
            "sec-websocket-key", "sec-websocket-version",
            "sec-websocket-protocol", "sec-websocket-extensions"
        };
        for (const char *r : reserved) {
            if (iequals(name, r)) {
                return true;
            }
        }
        return false;
    }

    /* A user header is rejected if the name/value carry CR/LF (header injection) or the name is reserved. */
    static bool isValidUserHeader(std::string_view name, std::string_view value) {
        if (!name.length() || isReservedHeader(name)) {
            return false;
        }
        for (char c : name) {
            if (c == '\r' || c == '\n' || c == ':') {
                return false;
            }
        }
        for (char c : value) {
            if (c == '\r' || c == '\n') {
                return false;
            }
        }
        return true;
    }

    /* --- Sec-WebSocket-Key: base64 of 16 strong random bytes --- */

    static void generateKey(char key[24]) {
        unsigned char bytes[16];
        RAND_bytes(bytes, sizeof(bytes));

        static const char *b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        char *dst = key;
        for (int i = 0; i < 15; i += 3) {
            *dst++ = b64[(bytes[i] >> 2) & 63];
            *dst++ = b64[((bytes[i] & 3) << 4) | ((bytes[i + 1] & 240) >> 4)];
            *dst++ = b64[((bytes[i + 1] & 15) << 2) | ((bytes[i + 2] & 192) >> 6)];
            *dst++ = b64[bytes[i + 2] & 63];
        }
        /* 16th byte (index 15) fills the final quad with one pad char */
        *dst++ = b64[(bytes[15] >> 2) & 63];
        *dst++ = b64[(bytes[15] & 3) << 4];
        *dst++ = '=';
        *dst++ = '=';
    }

    /* --- request builder (spec A.3b "Request builder") ---
     * host/port/target and the offered protocols/headers are assumed already validated by the caller
     * (ClientApp::connect rejects reserved names and CR/LF). defaultPort omits the ":port" from Host. */
    static std::string buildUpgradeRequest(std::string_view host, int port, bool defaultPort,
            std::string_view target, const char key[24], std::string_view protocolsCsv,
            const std::vector<std::pair<std::string, std::string>> &userHeaders) {

        std::string req;
        req.reserve(256);

        req += "GET ";
        req += (target.length() ? target : std::string_view("/"));
        req += " HTTP/1.1\r\n";

        req += "Host: ";
        bool ipv6 = (host.find(':') != std::string_view::npos) && host.front() != '[';
        if (ipv6) {
            req += '[';
        }
        req += host;
        if (ipv6) {
            req += ']';
        }
        if (!defaultPort) {
            req += ":";
            req += std::to_string(port);
        }
        req += "\r\n";

        req += "Upgrade: websocket\r\n";
        req += "Connection: Upgrade\r\n";

        req += "Sec-WebSocket-Key: ";
        req.append(key, 24);
        req += "\r\n";

        req += "Sec-WebSocket-Version: 13\r\n";

        if (protocolsCsv.length()) {
            req += "Sec-WebSocket-Protocol: ";
            req += protocolsCsv;
            req += "\r\n";
        }

        for (auto &h : userHeaders) {
            req += h.first;
            req += ": ";
            req += h.second;
            req += "\r\n";
        }

        req += "\r\n";
        return req;
    }

    /* --- proxy CONNECT request builder (spec A.3b "Proxy request builder") ---
     * Emits "CONNECT desthost:destport HTTP/1.1\r\nHost: desthost:destport\r\n" (port always explicit
     * per RFC 7231 §4.3.6; IPv6 literals bracketed) plus an optional Proxy-Authorization line. The auth
     * header VALUE (e.g. "Basic <base64(user:pass)>") is built by the addon in step 12 and passed in
     * ready here as authHeaderOrEmpty; empty means no userinfo on the proxy URL. */
    static std::string buildConnectRequest(std::string_view desthost, int destport,
            std::string_view authHeaderOrEmpty) {

        std::string req;
        req.reserve(128);

        /* An unbracketed ':' in the host means an IPv6 literal that must be bracketed in the target. */
        bool ipv6 = (desthost.find(':') != std::string_view::npos) && desthost.front() != '[';

        auto emitAuthority = [&]() {
            if (ipv6) {
                req += '[';
                req += desthost;
                req += ']';
            } else {
                req += desthost;
            }
            req += ':';
            req += std::to_string(destport);
        };

        req += "CONNECT ";
        emitAuthority();
        req += " HTTP/1.1\r\n";

        req += "Host: ";
        emitAuthority();
        req += "\r\n";

        if (authHeaderOrEmpty.length()) {
            req += "Proxy-Authorization: ";
            req += authHeaderOrEmpty;
            req += "\r\n";
        }

        req += "\r\n";
        return req;
    }

    /* --- response parser (spec A.3b, ~status line + headers) --- */

    struct ResponseHead {
        bool complete = false;                                    /* did we see the "\r\n\r\n" terminator */
        int status = 0;
        std::string_view reason;
        std::vector<std::pair<std::string, std::string>> headers; /* keys lower-cased, values trimmed */
        size_t headerBytes = 0;                                   /* offset just past the "\r\n\r\n" */
    };

    static std::string_view findHeader(const ResponseHead &head, std::string_view name) {
        for (auto &h : head.headers) {
            if (iequals(h.first, name)) {
                return h.second;
            }
        }
        return {};
    }

    /* Returns false only on a malformed status line; sets head.complete=false when the terminator has
     * not arrived yet (caller keeps buffering up to the 8 KiB cap). */
    static bool parseResponse(const char *data, size_t length, ResponseHead &head) {
        /* Locate the end of headers */
        const char *end = nullptr;
        if (length >= 4) {
            for (size_t i = 0; i + 4 <= length; i++) {
                if (data[i] == '\r' && data[i + 1] == '\n' && data[i + 2] == '\r' && data[i + 3] == '\n') {
                    end = data + i + 4;
                    break;
                }
            }
        }
        if (!end) {
            head.complete = false;
            return true;
        }
        head.complete = true;
        head.headerBytes = (size_t) (end - data);

        std::string_view buf(data, head.headerBytes);

        /* Status line: "HTTP/1.x <code> <reason>\r\n" */
        size_t lineEnd = buf.find("\r\n");
        std::string_view statusLine = buf.substr(0, lineEnd);
        if (statusLine.substr(0, 5) != "HTTP/") {
            return false;
        }
        size_t sp1 = statusLine.find(' ');
        if (sp1 == std::string_view::npos) {
            return false;
        }
        std::string_view rest = trim(statusLine.substr(sp1 + 1));
        size_t sp2 = rest.find(' ');
        std::string_view codeStr = (sp2 == std::string_view::npos) ? rest : rest.substr(0, sp2);
        if (codeStr.length() != 3) {
            return false;
        }
        int code = 0;
        for (char c : codeStr) {
            if (c < '0' || c > '9') {
                return false;
            }
            code = code * 10 + (c - '0');
        }
        head.status = code;
        head.reason = (sp2 == std::string_view::npos) ? std::string_view{} : trim(rest.substr(sp2 + 1));

        /* Headers */
        size_t pos = lineEnd + 2;
        while (pos < head.headerBytes) {
            size_t nl = buf.find("\r\n", pos);
            if (nl == std::string_view::npos || nl == pos) {
                break; /* empty line = end of headers */
            }
            std::string_view line = buf.substr(pos, nl - pos);
            size_t colon = line.find(':');
            if (colon != std::string_view::npos) {
                std::string_view name = trim(line.substr(0, colon));
                std::string_view value = trim(line.substr(colon + 1));
                std::string lower;
                lower.reserve(name.length());
                for (char c : name) {
                    lower += (char) tolower((unsigned char) c);
                }
                head.headers.emplace_back(std::move(lower), std::string(value));
            }
            pos = nl + 2;
        }
        return true;
    }

    /* Proxy CONNECT response parse (spec A.3b PROXY_CONNECT phase). The proxy replies with an ordinary
     * "HTTP/1.x <code> ..." status line followed by headers, so parseResponse handles it verbatim; this
     * named wrapper documents the reuse and that Proxy-Authenticate is reachable via findHeader() for
     * the failed.headers of a 407. Returns false only on a malformed status line; sets head.complete
     * false while the "\r\n\r\n" terminator has not yet arrived. */
    static bool parseProxyResponse(const char *data, size_t length, ResponseHead &head) {
        return parseResponse(data, length, head);
    }

    /* --- validators --- */

    /* Sec-WebSocket-Accept must equal SHA1/base64 of key + magic (WebSocketHandshake::generate). */
    static bool validateAccept(const char key[24], std::string_view accept) {
        char expected[29] = {};
        WebSocketHandshake::generate(key, expected);
        return accept.length() == 28 && memcmp(expected, accept.data(), 28) == 0;
    }

    /* The server-selected subprotocol (may be empty) must be one we offered. offeredCsv is the exact
     * comma-separated list we sent. */
    static bool validateProtocol(std::string_view offeredCsv, std::string_view chosen) {
        if (!chosen.length()) {
            return true;
        }
        size_t i = 0;
        while (i < offeredCsv.length()) {
            while (i < offeredCsv.length() && (offeredCsv[i] == ',' || offeredCsv[i] == ' ')) {
                i++;
            }
            size_t start = i;
            while (i < offeredCsv.length() && offeredCsv[i] != ',') {
                i++;
            }
            if (trim(offeredCsv.substr(start, i - start)) == chosen) {
                return true;
            }
        }
        return false;
    }
};

}

#endif // UWS_WEBSOCKETCLIENTHANDSHAKE_H
