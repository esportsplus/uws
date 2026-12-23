#ifndef UWS_CHUNKEDENCODING_H
#define UWS_CHUNKEDENCODING_H

/* Independent chunked encoding parser, used by HttpParser. */

#include <string>
#include <cstring>
#include <cstdlib>
#include <algorithm>
#include <string_view>
#include "MoveOnlyFunction.h"
#include <optional>

namespace uWS {

    constexpr uint64_t STATE_HAS_SIZE = 1ull << (sizeof(uint64_t) * 8 - 1);//0x80000000;
    constexpr uint64_t STATE_IS_CHUNKED = 1ull << (sizeof(uint64_t) * 8 - 2);//0x40000000;
    constexpr uint64_t STATE_IS_TRAILER = 1ull << (sizeof(uint64_t) * 8 - 4);
    constexpr uint64_t STATE_SIZE_MASK = ~(0x0full << (sizeof(uint64_t) * 8 - 4));//0x3FFFFFFF;
    constexpr uint64_t STATE_IS_ERROR = ~0ull;//0xFFFFFFFF;
    /* The size of a chunk is tracked including its trailing CRLF, which must not carry into the state bits */
    constexpr uint64_t MAX_CHUNK_SIZE = STATE_SIZE_MASK - 2;

    /* Cap on the chunk extensions of one request, all chunks taken together (RFC 9112 7.1.1) */
    constexpr unsigned int MAX_CHUNK_EXTENSION_BYTES = 16 * 1024;

    /* Tracks the chunk size line, which can be split at any byte. Must be reset for every request. */
    struct ChunkLine {
        enum Position : unsigned char {
            START,
            SIZE,
            EXTENSION,
            CR
        } position = START;
        unsigned int extensionBytes = 0;
    };

    inline uint64_t chunkSize(uint64_t state) {
        return state & STATE_SIZE_MASK;
    }

    /* Returns 16 for anything but a hexadecimal digit */
    inline unsigned int hexDigit(unsigned char c) {
        if (c >= '0' && c <= '9') {
            return c - '0';
        } else if (c >= 'A' && c <= 'F') {
            return c - 'A' + 10;
        } else if (c >= 'a' && c <= 'f') {
            return c - 'a' + 10;
        }
        return 16;
    }

    /* Consumes 1*HEXDIG [ chunk-ext ] CRLF, or as much of it as there is data. Updates state, which has
     * its size once the line is complete. */
    inline void consumeChunkLine(std::string_view &data, uint64_t &state, ChunkLine &line) {
        while (data.length()) {
            unsigned char c = (unsigned char) data[0];
            data.remove_prefix(1);

            if (line.position == ChunkLine::CR) {
                if (c != '\n') {
                    state = STATE_IS_ERROR;
                    return;
                }
                line.position = ChunkLine::START;
                state += 2; // include the two last /r/n
                state |= STATE_HAS_SIZE | STATE_IS_CHUNKED;
                return;
            }

            if (line.position != ChunkLine::EXTENSION) {
                unsigned int number = hexDigit(c);
                if (number < 16) {
                    if (chunkSize(state) > (MAX_CHUNK_SIZE - number) / 16) {
                        state = STATE_IS_ERROR;
                        return;
                    }
                    state = STATE_IS_CHUNKED | (chunkSize(state) * 16 + number);
                    line.position = ChunkLine::SIZE;
                    continue;
                }

                /* The size needs at least one digit, and only an extension or the line ending can follow it */
                if (line.position == ChunkLine::START || (c != ';' && c != '\r')) {
                    state = STATE_IS_ERROR;
                    return;
                }
            }

            if (c == '\r') {
                line.position = ChunkLine::CR;
                continue;
            }

            /* Extensions are ignored, but control characters are never valid in them, not even when quoted */
            line.position = ChunkLine::EXTENSION;
            if ((c < 32 && c != '\t') || c == 127 || ++line.extensionBytes > MAX_CHUNK_EXTENSION_BYTES) {
                state = STATE_IS_ERROR;
                return;
            }
        }
    }

    inline void decChunkSize(uint64_t &state, unsigned int by) {

        //unsigned int bits = state & STATE_IS_CHUNKED;

        state = (state & ~STATE_SIZE_MASK) | (chunkSize(state) - by);

        //state |= bits;
    }

    inline bool hasChunkSize(uint64_t state) {
        return state & STATE_HAS_SIZE;
    }

    /* Are we in the middle of parsing chunked encoding? */
    inline bool isParsingChunkedEncoding(uint64_t state) {
        return state & ~STATE_SIZE_MASK;
    }

    inline bool isParsingInvalidChunkedEncoding(uint64_t state) {
        return state == STATE_IS_ERROR;
    }

    /* Returns next chunk (never empty), or nullopt if all data was consumed, on error, or when the last
     * chunk was reached. In the latter case state is STATE_IS_TRAILER and data stands on the trailer section. */
    static std::optional<std::string_view> getNextChunk(std::string_view &data, uint64_t &state, ChunkLine &line) {
        while (data.length()) {

            // HttpParser consumes trailer headers, since they can span input segments.
            if (state & STATE_IS_TRAILER) {
                return std::nullopt;
            }

            if (!hasChunkSize(state)) {
                consumeChunkLine(data, state, line);
                if (isParsingInvalidChunkedEncoding(state)) {
                    return std::nullopt;
                }
                if (hasChunkSize(state) && chunkSize(state) == 2) {
                    state = STATE_IS_TRAILER;
                    return std::nullopt;
                }
                continue;
            }

            // do we have data to emit all?
            if (data.length() >= chunkSize(state)) {
                /* A remaining size of 1 means CR was consumed in the previous input */
                if ((chunkSize(state) >= 2 && data[chunkSize(state) - 2] != '\r') || data[chunkSize(state) - 1] != '\n') {
                    state = STATE_IS_ERROR;
                    return std::nullopt;
                }

                // emit all but 2 bytes then reset state to 0 and goto beginning
                // not fin
                std::string_view emitSoon;
                bool shouldEmit = false;
                if (chunkSize(state) > 2) {
                    emitSoon = std::string_view(data.data(), chunkSize(state) - 2);
                    shouldEmit = true;
                }
                data.remove_prefix(chunkSize(state));
                state = STATE_IS_CHUNKED;
                if (shouldEmit) {
                    return emitSoon;
                }
                continue;
            } else {
                /* Validate CR even when LF arrives in the next input */
                if (data.length() == chunkSize(state) - 1 && data.back() != '\r') {
                    state = STATE_IS_ERROR;
                    return std::nullopt;
                }

                /* We will consume all our input data */
                std::string_view emitSoon;
                if (chunkSize(state) > 2) {
                    uint64_t maximalAppEmit = chunkSize(state) - 2;
                    if (data.length() > maximalAppEmit) {
                        emitSoon = data.substr(0, maximalAppEmit);
                    } else {
                        //cb(data);
                        emitSoon = data;
                    }
                }
                decChunkSize(state, (unsigned int) data.length());
                state |= STATE_IS_CHUNKED;
                // new: decrease data by its size (bug)
                data.remove_prefix(data.length()); // ny bug fix för getNextChunk
                if (emitSoon.length()) {
                    return emitSoon;
                } else {
                    return std::nullopt;
                }
            }
        }

        return std::nullopt;
    }

    /* This is really just a wrapper for convenience */
    struct ChunkIterator {

        std::string_view *data;
        std::optional<std::string_view> chunk;
        uint64_t *state;
        ChunkLine *line;

        ChunkIterator(std::string_view *data, uint64_t *state, ChunkLine *line) : data(data), state(state), line(line) {
            chunk = uWS::getNextChunk(*data, *state, *line);
        }

        ChunkIterator() {

        }

        ChunkIterator begin() {
            return *this;
        }

        ChunkIterator end() {
            return ChunkIterator();
        }

        std::string_view operator*() {
            if (!chunk.has_value()) {
                std::abort();
            }
            return chunk.value();
        }

        bool operator!=(const ChunkIterator &other) const {
            return other.chunk.has_value() != chunk.has_value();
        }

        ChunkIterator &operator++() {
            chunk = uWS::getNextChunk(*data, *state, *line);
            return *this;
        }

    };
}

#endif // UWS_CHUNKEDENCODING_H
