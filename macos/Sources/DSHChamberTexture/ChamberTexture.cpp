// Use the pinned Mach transport, including PID audit, send-right management and
// DSTX validation. No Electron headers, Node VM or request parsing in Swift.
#include "ChamberTexture.h"
#include <dispatch/dispatch.h>
#include <atomic>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include "../../../vendor/harness-checkout/apps/desktop/native/shared-texture/ingress-darwin.cc"

struct ChamberReceiver final : ingress::Handler, std::enable_shared_from_this<ChamberReceiver> {
    std::unique_ptr<ingress::Transport> port;
    std::atomic<bool> stopped{false};
    std::atomic<unsigned> pending{0};
    ChamberPresent present;
    dispatch_queue_t replies = dispatch_queue_create("chamber.texture.replies", DISPATCH_QUEUE_SERIAL);

    ~ChamberReceiver() { dispatch_release(replies); }
    ingress::Queued frame(ingress::Frame& input) override;
};

struct ChamberFrame {
    std::shared_ptr<ChamberReceiver> owner;
    ingress::Frame input;
    int result = 0;
};

static void settle(void *context) {
    std::unique_ptr<ChamberFrame> ticket(static_cast<ChamberFrame *>(context));
    auto& peer = *ticket->owner;
    const auto id = ticket->input.header.request_id;
    ingress::release_handle(ticket->input.handle);
    if (ticket->result == 2) {
        const char error[] = "Unsupported preview surface";
        peer.port->reply(id, dstx::DSTX_DELIVERED_ERROR, dstx::kDstxNoReferenceKept, error, sizeof(error) - 1);
    } else {
        peer.port->reply(id, dstx::DSTX_DELIVERED_OK, 0, "", 0);
        peer.port->reply(id, ticket->result == 0 ? dstx::DSTX_SETTLED_RELEASED : dstx::DSTX_SETTLED_INVALIDATED,
                         0, "", 0);
    }
    --peer.pending;
}

void ChamberTextureFinish(ChamberFrame *ticket, int result) {
    ticket->result = result;
    dispatch_async_f(ticket->owner->replies, ticket, settle);
}

static void display(void *context) {
    auto ticket = static_cast<ChamberFrame *>(context);
    auto& peer = *ticket->owner;
    auto& frame = ticket->input;
    const auto& header = frame.header;
    if (peer.stopped) return ChamberTextureFinish(ticket, 0);
    auto surface = reinterpret_cast<IOSurfaceRef>(frame.handle);
    if (header.pixel_format != dstx::DSTX_PIXEL_BGRA || !surface ||
        IOSurfaceGetWidth(surface) != header.width || IOSurfaceGetHeight(surface) != header.height ||
        IOSurfaceGetBytesPerElement(surface) != 4 || IOSurfaceGetPlaneCount(surface) != 0) {
        return ChamberTextureFinish(ticket, 2);
    }
    peer.present(&peer, ticket, surface, frame.metadata.data(), frame.metadata.size(), header.width, header.height);
}

ingress::Queued ChamberReceiver::frame(ingress::Frame& input) {
    if (stopped) return ingress::Queued::Closed;
    // One reader. Bound queued main-thread work as well as outstanding GPU work.
    if (pending >= 24) return ingress::Queued::Full;
    auto ticket = new ChamberFrame{shared_from_this(), std::move(input)};
    ++pending;
    dispatch_async_f(dispatch_get_main_queue(), ticket, display);
    return ingress::Queued::Accepted;
}

// Open/stop run on the main thread. The receiver thread and every queued frame
// retain their own references across host replacement and document teardown.
static std::shared_ptr<ChamberReceiver> active;

ChamberReceiver *ChamberTextureOpen(uint32_t pid, ChamberPresent present) {
    if (!pid || !present || active) return nullptr;
    auto peer = std::make_shared<ChamberReceiver>();
    std::string error;
    peer->port = ingress::open_transport(pid, error);
    if (!peer->port) return nullptr;
    peer->present = present;
    active = peer;
    std::thread([peer] {
        peer->port->run(*peer);
        peer->stopped = true;
    }).detach();
    return peer.get();
}

const char *ChamberTextureEndpoint(ChamberReceiver *peer) {
    return peer->port->endpoint().c_str();
}

void ChamberTextureStop(ChamberReceiver *peer) {
    if (!peer || active.get() != peer) return;
    if (!peer->stopped.exchange(true)) peer->port->stop();
    active.reset();
}
