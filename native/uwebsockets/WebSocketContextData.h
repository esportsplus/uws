#ifndef UWS_WEBSOCKETCONTEXTDATA_H
#define UWS_WEBSOCKETCONTEXTDATA_H

#include "Loop.h"
#include "AsyncSocket.h"

#include "MoveOnlyFunction.h"
#include <string_view>
#include <vector>

#include "WebSocketProtocol.h"
#include "TopicTree.h"
#include "WebSocketData.h"

namespace uWS {

/* Type queued up when publishing */
struct TopicTreeMessage {
    std::string message;
    /*OpCode*/ int opCode;
    bool compress;
    /* Filled by the first subscriber on the shared compressor, reused by the rest (see WebSocket::send) */
    std::string compressed = {};

    /* Where a finished frame is in one of the buffers of Queue. A length of 0 is no frame */
    struct Frame {
        size_t offset = 0, length = 0;
    } plain = {}, deflated = {};

    struct Queue;
};

/* Messages between publish and drain, along with their frames. The server does not mask what it sends, so a frame is the
 * same for every subscriber. As frames are kept in order, a run of messages is one piece of memory and takes one write. */
struct TopicTreeMessage::Queue {
private:
    static constexpr size_t MAX_MESSAGES = 65535, MAX_LENGTH = 16 * 1024 * 1024, KEEP_CAPACITY = 1024 * 1024;

    std::vector<TopicTreeMessage> messages;
    std::string plainFrames, deflatedFrames;

    static Frame append(std::string &frames, std::string_view payload, int opCode, bool compressed) {
        Frame frame = {frames.length(), protocol::messageFrameSize<true>(payload.length())};
        frames.resize(frame.offset + frame.length);
        protocol::formatMessage<true>(frames.data() + frame.offset, payload.data(), payload.length(), (OpCode) opCode, payload.length(), compressed, true);
        return frame;
    }

    static void reset(std::string &frames) {
        frames.clear();
        if (frames.capacity() > KEEP_CAPACITY) {
            frames.shrink_to_fit();
        }
    }

public:
    /* Scratch space for putting together what is not in one piece */
    std::string gathered;

    TopicTreeMessage &operator[](uint32_t i) {
        return messages[i];
    }

    size_t size() const {
        return messages.size();
    }

    bool full() const {
        return messages.size() >= MAX_MESSAGES || plainFrames.length() >= MAX_LENGTH;
    }

    void push(TopicTreeMessage &&message) {
        message.plain = append(plainFrames, message.message, message.opCode, false);
        messages.push_back(std::move(message));
    }

    void clear() {
        messages.clear();
        reset(plainFrames);
        reset(deflatedFrames);
        reset(gathered);
    }

    /* Invalidates what frame returned */
    void deflate(TopicTreeMessage &message, LoopData *loopData) {
        if (message.deflated.length) {
            return;
        }
        if (message.compressed.empty()) {
            message.compressed = loopData->deflationStream->deflate(loopData->zlibContext, message.message, true);
        }
        message.deflated = append(deflatedFrames, message.compressed, message.opCode, true);
    }

    std::string_view frame(const TopicTreeMessage &message, bool deflated) const {
        const Frame &frame = deflated ? message.deflated : message.plain;
        return {(deflated ? deflatedFrames : plainFrames).data() + frame.offset, frame.length};
    }
};

struct TopicTreeBigMessage {
    std::string_view message;
    /*OpCode*/ int opCode;
    bool compress;
    std::string compressed = {};
};

template <bool, bool, typename> struct WebSocket;

/* todo: this looks identical to WebSocketBehavior, why not just std::move that entire thing in? */

template <bool SSL, bool isServer, typename USERDATA>
struct WebSocketContextData {
private:

public:

    /* This one points to the App's shared topicTree, null for a client */
    TopicTree<TopicTreeMessage, TopicTreeBigMessage> *topicTree;

    /* The callbacks for this context */
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *)> openHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, std::string_view, OpCode)> messageHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, std::string_view, OpCode)> droppedHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *)> drainHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, std::string_view, int, int)> subscriptionHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, int, std::string_view)> closeHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, std::string_view)> pingHandler = nullptr;
    MoveOnlyFunction<void(WebSocket<SSL, isServer, USERDATA> *, std::string_view)> pongHandler = nullptr;

    /* Fired once per socket AFTER its transport close fully completes (WebSocketData destroyed), for BOTH
     * the abrupt path and the graceful end() path - unlike closeHandler, which end() emits early while the
     * socket is still open. Null on server contexts; the outbound client sets it to retire the per-connect
     * slot only once the frame socket is truly gone, so a slot's contexts are never freed under a live
     * socket (spec production-fixes F1). */
    MoveOnlyFunction<void()> socketClosedHandler = nullptr;

    /* Settings for this context */
    size_t maxPayloadLength = 0;

    /* We do need these for async upgrade */
    CompressOptions compression;

    /* There needs to be a maxBackpressure which will force close everything over that limit */
    size_t maxBackpressure = 0;
    bool closeOnBackpressureLimit;
    bool resetIdleTimeoutOnSend;
    bool sendPingsAutomatically;
    unsigned short maxLifetime;

    /* These are calculated on creation */
    std::pair<unsigned short, unsigned short> idleTimeoutComponents;

    /* This is run once on start-up */
    void calculateIdleTimeoutComponents(unsigned short idleTimeout) {
        unsigned short margin = 4;

        if (!idleTimeout) {
            idleTimeoutComponents = {0, margin};
            return;
        }

        /* 4, 8 or 16 seconds margin based on idleTimeout */
        while ((int) idleTimeout - margin * 2 >= margin * 2 && margin < 16) {
            margin = (unsigned short) (margin << 1);
        }
        idleTimeoutComponents = {
            idleTimeout - (sendPingsAutomatically ? margin : 0), /* reduce normal idleTimeout if it is extended by ping-timeout */
            margin /* ping-timeout - also used for end() timeout */
        };
    }

    ~WebSocketContextData() {

    }

    WebSocketContextData(TopicTree<TopicTreeMessage, TopicTreeBigMessage> *topicTree) : topicTree(topicTree) {

    }
};

}

#endif // UWS_WEBSOCKETCONTEXTDATA_H
