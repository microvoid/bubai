"""Compare Maestro captures on the same simulator, display scale and appearance."""
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter, ImageStat

# Normalized coordinates omit the live clock and fixture-dependent message times.
REGIONS = {
    "04-more": {"top-right community menu": (.37, .06, .97, .346)},
    "01-home": {
        "toolbar and Messages title": (.025, .059, .98, .172),
        "personal and team headings": (.028, .19, .84, .325),
        "channel names and spacing": (.032, .325, .75, .565),
        "direct messages section": (.032, .57, .78, .666),
        "floating search, compose and voice": (.16, .90, .87, .975),
    },
    "02-channel": {
        "channel toolbar": (.017, .058, .80, .127),
        "Markdown and code": (.15, .714, .90, .857),
        "reply preview": (.145, .858, .78, .898),
        "composer": (.055, .907, .94, .969),
    },
    "03-thread": {
        "thread toolbar": (.017, .058, .80, .127),
        "root message": (.15, .224, .86, .366),
        "reply bubble": (.15, .492, .83, .543),
        "composer": (.055, .907, .94, .969),
    },
}

# The iOS safe areas and dynamic type metrics place these controls at different heights.
IOS_REGIONS = {
    "04-more": {"top-right community menu": (.355, .074, .975, .366)},
    "01-home": {
        "toolbar and Messages title": (.02, .071, .98, .194),
        "personal and team headings": (.026, .207, .85, .349),
        "channel names and spacing": (.032, .352, .75, .607),
        "direct messages section": (.032, .612, .78, .706),
        "floating search, compose and voice": (.17, .884, .87, .965),
    },
    "02-channel": {
        "channel toolbar": (.016, .075, .83, .143),
        "Markdown and code": (.16, .688, .87, .839),
        "reply preview": (.15, .841, .78, .883),
        "composer": (.055, .891, .943, .964),
    },
    "03-thread": {
        "thread toolbar": (.016, .075, .83, .144),
        "root message": (.157, .246, .862, .399),
        "reply bubble": (.156, .526, .82, .578),
        "composer": (.055, .891, .943, .964),
    },
}


def compare(reference, capture):
    failures = []
    regions_by_screen = IOS_REGIONS if Path(reference).name == "ios-light" else REGIONS
    for screen, regions in regions_by_screen.items():
        expected, actual = [Image.open(Path(folder, screen + ".png")).convert("RGB") for folder in (reference, capture)]
        if actual.size != expected.size:
            failures.append(f"{screen}: expected {expected.size}, got {actual.size}")
            continue
        for name, bounds in regions.items():
            box = tuple(round(dim * bound) for dim, bound in zip(expected.size * 2, bounds))
            a, b = [im.crop(box).filter(ImageFilter.GaussianBlur(1)) for im in (expected, actual)]
            delta = ImageChops.difference(a, b).convert("L")
            changed = sum(delta.histogram()[20:]) / (delta.width * delta.height)
            mean = ImageStat.Stat(delta).mean[0]
            if changed > .018 or mean > 1.8:
                failures.append(f"{screen} / {name}: {changed:.1%} changed, mean difference {mean:.2f}")
    if failures:
        raise SystemExit("\n".join(failures))
    print("All checked screen regions match.")


if __name__ == "__main__":
    compare(*sys.argv[1:])
