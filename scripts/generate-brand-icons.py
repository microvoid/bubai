"""Regenerate the shipped app icons from the Web logo. Requires pnpm install, Python 3 and Pillow."""

from pathlib import Path
from shutil import copyfile
import struct
import subprocess
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'apps/web/src/assets/bubai-logo.svg'
DESKTOP = ROOT / 'apps/desktop/src-tauri/icons'
MOBILE = ROOT / 'apps/mobile/assets'
TAURI = ROOT / 'apps/desktop/node_modules/@tauri-apps/cli/tauri.js'
SVG_NS = 'http://www.w3.org/2000/svg'


def export(source, destination, *options):
    subprocess.run(['node', TAURI, 'icon', source, '-o', destination, *options], check=True)


def write_icns(source, destination):
    # Tauri emits the same image records in arbitrary order on each run.
    data = source.read_bytes()
    records = []
    offset = 8  # Skip the ICNS type and total size.
    while offset < len(data):
        size = struct.unpack_from('>I', data, offset + 4)[0]
        if size < 8 or offset + size > len(data):
            raise ValueError('Invalid ICNS record size')
        records.append(data[offset:offset + size])
        offset += size
    destination.write_bytes(data[:8] + b''.join(sorted(records)))


def main():
    with TemporaryDirectory() as tmp:
        temp = Path(tmp)
        svg = ET.parse(SOURCE)
        root = svg.getroot()
        tile = root.find(f'{{{SVG_NS}}}rect')
        if tile is None or 'fill' not in tile.attrib:
            raise ValueError('Expected the Web logo to have a solid background tile')
        background = tile.attrib['fill']

        icons = temp / 'icons'
        export(SOURCE, icons, '--ios-color', background)
        for name in ('32x32.png', '64x64.png', '128x128.png', '128x128@2x.png', 'icon.png'):
            copyfile(icons / name, DESKTOP / name)
        write_icns(icons / 'icon.icns', DESKTOP / 'icon.icns')

        # iOS applies its own mask and requires an opaque App Store icon.
        with Image.open(icons / 'ios/AppIcon-512@2x.png') as icon:
            icon.convert('RGB').save(MOBILE / 'icon.png')
        copyfile(icons / 'icon.png', MOBILE / 'splash-icon.png')

        # Android supplies its own solid tile and masks/parallaxes the foreground.
        # Keep the mark centered within the 66 dp safe circle of a 108 dp layer.
        root.remove(tile)
        x, y, width, height = map(float, root.attrib['viewBox'].split())
        foreground_scale = 0.64
        inset = (width / foreground_scale - width) / 2
        root.set('viewBox', f'{x - inset:g} {y - inset:g} {width + 2 * inset:g} {height + 2 * inset:g}')
        ET.register_namespace('', SVG_NS)
        foreground = temp / 'foreground.svg'
        svg.write(foreground, encoding='utf-8')
        adaptive = temp / 'adaptive'
        export(foreground, adaptive, '-p', '1024')
        copyfile(adaptive / '1024x1024.png', MOBILE / 'adaptive-icon.png')


if __name__ == '__main__':
    main()
