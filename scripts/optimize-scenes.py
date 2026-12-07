"""Build delivery images from the retained original PNGs (requires Pillow)."""
import json
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parents[1]
assets = root / "public/assets"
manifest = []
for name in ("island", "mountains", "orbit", "forest"):
    source = assets / f"diorama-{name}.png"
    with Image.open(source) as image:
        image = image.convert("RGBA")
        full = assets / f"diorama-{name}.webp"
        image.save(full, "WEBP", quality=86, method=6, exact=True)
        thumb = assets / f"diorama-{name}-thumb.webp"
        preview = image.copy()
        preview.thumbnail((192, 128), Image.Resampling.LANCZOS)
        preview.save(thumb, "WEBP", quality=78, method=6, exact=True)
        manifest.append({"scene": name, "sourceBytes": source.stat().st_size,
                         "webpBytes": full.stat().st_size, "thumbnailBytes": thumb.stat().st_size,
                         "size": image.size, "thumbnailSize": preview.size})
print(json.dumps(manifest, indent=2))
