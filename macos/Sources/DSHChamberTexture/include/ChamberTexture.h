// The Swift side only borrows an IOSurface until it settles its ticket.
#pragma once
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ChamberReceiver ChamberReceiver;
typedef struct ChamberFrame ChamberFrame;
typedef void (*ChamberPresent)(ChamberReceiver *receiver, ChamberFrame *ticket,
                               void *surface, const char *metadata, size_t length,
                               uint32_t width, uint32_t height);

ChamberReceiver *ChamberTextureOpen(uint32_t pid, ChamberPresent present);
const char *ChamberTextureEndpoint(ChamberReceiver *receiver);
void ChamberTextureStop(ChamberReceiver *receiver);
// 0: released, 1: GPU failure (never recycle), 2: rejected before import.
void ChamberTextureFinish(ChamberFrame *ticket, int result);

#ifdef __cplusplus
}
#endif
