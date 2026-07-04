"""Map tile caching proxy + offline prefetch.

The frontend requests tiles from the backend at /tiles/{layer}/{z}/{x}/{y}.
The backend serves them from an on-disk cache, fetching (and saving) from the
upstream provider on a miss. Once an area is cached — or pre-fetched with the
`menara_prefetch` command — the map works with no internet, like Mission
Planner's tile prefetch.
"""
from __future__ import annotations

import argparse
import math
import os
from pathlib import Path

import httpx

# layer -> function(z, x, y) -> upstream URL. Note Esri swaps y/x vs OSM.
LAYERS = {
    "osm": lambda z, x, y: f"https://a.tile.openstreetmap.org/{z}/{x}/{y}.png",
    "sat": lambda z, x, y: ("https://server.arcgisonline.com/ArcGIS/rest/services/"
                            f"World_Imagery/MapServer/tile/{z}/{y}/{x}"),
}
_HEADERS = {"User-Agent": "menara-gcs/0.0 (+https://local)"}


def deg2num(lat: float, lon: float, zoom: int) -> tuple[int, int]:
    lat_r = math.radians(lat)
    n = 2 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n)
    return x, y


class TileCache:
    """Async, used by the FastAPI tile endpoint."""

    def __init__(self, cache_dir: Path):
        self.cache_dir = Path(cache_dir)
        self._client: httpx.AsyncClient | None = None

    def _client_lazy(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=10.0, headers=_HEADERS, follow_redirects=True)
        return self._client

    def _path(self, layer: str, z: int, x: int, y: int) -> Path:
        return self.cache_dir / layer / str(z) / str(x) / f"{y}.png"

    async def get(self, layer: str, z: int, x: int, y: int) -> bytes | None:
        if layer not in LAYERS:
            return None
        path = self._path(layer, z, x, y)
        if path.is_file():
            return path.read_bytes()
        try:
            resp = await self._client_lazy().get(LAYERS[layer](z, x, y))
            resp.raise_for_status()
            data = resp.content
        except Exception:
            return None
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".png.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
        return data

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()


def _default_cache_dir() -> Path:
    return Path(os.path.expanduser("~/.cache/menara/tiles"))


def prefetch_main() -> None:
    """CLI: download all tiles covering a bbox across a zoom range into the cache."""
    p = argparse.ArgumentParser(prog="menara_prefetch",
                                description="Pre-download map tiles for offline use.")
    p.add_argument("--bbox", required=True, help="minlat,minlon,maxlat,maxlon")
    p.add_argument("--zoom", default="12-18", help="single zoom or range, e.g. 12-19")
    p.add_argument("--layer", default="sat", choices=list(LAYERS))
    p.add_argument("--cache-dir", default=str(_default_cache_dir()))
    args = p.parse_args()

    try:
        minlat, minlon, maxlat, maxlon = (float(v) for v in args.bbox.split(","))
    except ValueError:
        raise SystemExit("--bbox must be 'minlat,minlon,maxlat,maxlon'")
    if "-" in args.zoom:
        z0, z1 = (int(v) for v in args.zoom.split("-"))
    else:
        z0 = z1 = int(args.zoom)

    cache = Path(args.cache_dir)
    layer_fn = LAYERS[args.layer]
    total = fetched = cached = failed = 0
    with httpx.Client(timeout=10.0, headers=_HEADERS, follow_redirects=True) as client:
        for z in range(z0, z1 + 1):
            x0, y0 = deg2num(maxlat, minlon, z)  # NW corner
            x1, y1 = deg2num(minlat, maxlon, z)  # SE corner
            xr = range(min(x0, x1), max(x0, x1) + 1)
            yr = range(min(y0, y1), max(y0, y1) + 1)
            print(f"zoom {z}: {len(xr)}x{len(yr)} = {len(xr) * len(yr)} tiles")
            for x in xr:
                for y in yr:
                    total += 1
                    path = cache / args.layer / str(z) / str(x) / f"{y}.png"
                    if path.is_file():
                        cached += 1
                        continue
                    try:
                        r = client.get(layer_fn(z, x, y))
                        r.raise_for_status()
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(r.content)
                        fetched += 1
                    except Exception:
                        failed += 1
    print(f"done: {total} tiles ({fetched} fetched, {cached} already cached, {failed} failed) -> {cache}")


if __name__ == "__main__":
    prefetch_main()
