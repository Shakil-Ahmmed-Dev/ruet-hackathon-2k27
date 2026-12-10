import json
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from sequencer import NightWatchManager

manager = NightWatchManager()


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    await manager.close()


app = FastAPI(title="Night Watch", lifespan=lifespan)


@app.get("/health")
async def health():
    return JSONResponse(status_code=200, content={"status": "ok"})


@app.post("/decide")
async def decide(request: Request):
    raw_body = await request.body()
    try:
        payload = json.loads(raw_body)
    except Exception:
        return JSONResponse(status_code=400, content={"error": "MALFORMED_JSON"})

    status, body = await manager.handle_event(payload)
    return JSONResponse(status_code=status, content=body)