"""Generate the Chill Code icon set from the painted spirit artwork.

Run from the repository root:
    uv run --with pillow python3 scripts/gen-spirit-icons.py

Replaces the prod-channel placeholder icons in assets/prod and apps/web/public
with the painted forest-spirit artwork, following the existing conventions:
macOS icons keep the 826px body inset 99px on every side, iOS/universal and
web icons are full bleed, and favicons are downsampled from the 512 master.
"""

from __future__ import annotations

import io
import shutil
from pathlib import Path

from PIL import Image

SRC = Path("/tmp/chillcode-concepts/icon-chillcode-v3.png")
ROOT = Path(__file__).resolve().parent.parent
PROD = ROOT / "assets" / "prod"
WEB_PUBLIC = ROOT / "apps" / "web" / "public"

MAC_BODY = 826
MAC_INSET = 99


def master() -> Image.Image:
    im = Image.open(SRC).convert("RGB")
    side = min(im.size)
    left = (im.width - side) // 2
    top = (im.height - side) // 2
    return im.crop((left, top, left + side, top + side))


def rounded_mask(size: int, radius_ratio: float = 0.2237) -> Image.Image:
    """Squircle-ish mask matching the macOS/iOS icon corner radius ratio."""
    import PIL.ImageDraw as ImageDraw

    scale = 4
    big = Image.new("L", (size * scale, size * scale), 0)
    draw = ImageDraw.Draw(big)
    r = int(size * scale * radius_ratio)
    draw.rounded_rectangle([0, 0, size * scale - 1, size * scale - 1], radius=r, fill=255)
    return big.resize((size, size), Image.LANCZOS)


def save_png(im: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, format="PNG", optimize=True)
    print(f"  {path.relative_to(ROOT)}  {im.size[0]}x{im.size[1]}")


def save_ico(base: Image.Image, path: Path, sizes: tuple[int, ...]) -> None:
    """Write an ICO container holding one PNG frame per requested size.

    Pillow only emits every requested frame when the source is at least as large
    as the largest one and `append_images` carries the pre-scaled frames, so the
    frames are built explicitly and written by hand.
    """
    import struct

    frames: list[tuple[int, bytes]] = []
    for s in sizes:
        buf = io.BytesIO()
        full_bleed(base, s).save(buf, format="PNG", optimize=True)
        frames.append((s, buf.getvalue()))

    header = struct.pack("<HHH", 0, 1, len(frames))
    offset = 6 + 16 * len(frames)
    entries = b""
    blobs = b""
    for s, data in frames:
        dim = 0 if s >= 256 else s
        entries += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset)
        blobs += data
        offset += len(data)

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(header + entries + blobs)
    print(f"  {path.relative_to(ROOT)}  {len(frames)} frames {sizes}")


def write_logo_svg(base: Image.Image, path: Path) -> None:
    """A plain square SVG wrapper around the artwork, for docs and in-app use."""
    import base64

    buf = io.BytesIO()
    full_bleed(base, 256).save(buf, format="PNG", optimize=True)
    data = base64.b64encode(buf.getvalue()).decode("ascii")
    svg = (
        '<svg width="256" height="256" viewBox="0 0 256 256" '
        'xmlns="http://www.w3.org/2000/svg">\n'
        f'  <image width="256" height="256" href="data:image/png;base64,{data}"/>\n'
        "</svg>\n"
    )
    path.write_text(svg, encoding="utf-8")
    print(f"  {path.relative_to(ROOT)}  256x256 embedded")


def mac_icon(base: Image.Image) -> Image.Image:
    """1024 canvas, 826 body inset 99px, rounded corners, transparent margin."""
    canvas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    body = base.resize((MAC_BODY, MAC_BODY), Image.LANCZOS).convert("RGBA")
    body.putalpha(rounded_mask(MAC_BODY))
    canvas.paste(body, (MAC_INSET, MAC_INSET), body)
    return canvas


def full_bleed(base: Image.Image, size: int) -> Image.Image:
    im = base.resize((size, size), Image.LANCZOS).convert("RGBA")
    im.putalpha(rounded_mask(size))
    return im


def main() -> None:
    if not SRC.exists():
        raise SystemExit(f"missing source artwork: {SRC}")

    base = master()
    print(f"source: {SRC} -> {base.size}")

    print("\nassets/prod:")
    mac = mac_icon(base)
    save_png(mac, PROD / "black-macos-1024.png")

    ios = full_bleed(base, 1024)
    save_png(ios, PROD / "black-ios-1024.png")
    save_png(ios, PROD / "black-universal-1024.png")

    w512 = full_bleed(base, 512)
    save_png(w512, PROD / "t3-black-web-icon-512x512.png")
    save_png(w512.resize((192, 192), Image.LANCZOS), PROD / "t3-black-web-icon-192x192.png")
    save_png(w512.resize((180, 180), Image.LANCZOS), PROD / "t3-black-web-apple-touch-180.png")
    save_png(w512.resize((32, 32), Image.LANCZOS), PROD / "t3-black-web-favicon-32x32.png")
    save_png(w512.resize((16, 16), Image.LANCZOS), PROD / "t3-black-web-favicon-16x16.png")

    print("\napps/web/public:")
    for name, src in [
        ("icon-512x512.png", PROD / "t3-black-web-icon-512x512.png"),
        ("icon-192x192.png", PROD / "t3-black-web-icon-192x192.png"),
        ("apple-touch-icon.png", PROD / "t3-black-web-apple-touch-180.png"),
        ("favicon-32x32.png", PROD / "t3-black-web-favicon-32x32.png"),
        ("favicon-16x16.png", PROD / "t3-black-web-favicon-16x16.png"),
    ]:
        shutil.copyfile(src, WEB_PUBLIC / name)
        print(f"  apps/web/public/{name}")

    print("\nICO containers:")
    save_ico(base, PROD / "t3-black-windows.ico", (16, 24, 32, 48, 64, 128, 256))
    save_ico(base, PROD / "t3-black-web-favicon.ico", (16, 32, 48))
    shutil.copyfile(PROD / "t3-black-web-favicon.ico", WEB_PUBLIC / "favicon.ico")
    print("  apps/web/public/favicon.ico")

    print("\nSVG:")
    write_logo_svg(base, PROD / "logo.svg")
    write_logo_svg(base, PROD / "app-icon.icon" / "Assets" / "text.svg")


if __name__ == "__main__":
    main()
