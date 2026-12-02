"""Rebuild Enkai's candidate iOS artwork offline with Python 3 and Pillow."""

from pathlib import Path

from PIL import Image, ImageDraw


OUT = Path(__file__).resolve().parents[1] / "native" / "ios-art"
# Enkai's theme color, Supper Club wine and cream, and After Hours gold.
CHARCOAL, WINE, CREAM, GOLD = "#171b19", "#7c3547", "#fbf1e6", "#efd1a6"


def make_mark(size):
    # Draw in a 512-unit square. The oversized, opaque canvas is downsampled
    # once so the bowl and tapered chopsticks stay smooth at home-screen size.
    scale = 4
    art = Image.new("RGB", (512 * scale, 512 * scale), CHARCOAL)
    draw = ImageDraw.Draw(art)

    def polygon(points, color):
        draw.polygon([(round(x * scale), round(y * scale)) for x, y in points], fill=color)

    def curve(start, handle1, handle2, end):
        points = []
        for step in range(65):
            t = step / 64
            u = 1 - t
            points.append(tuple(u**3 * a + 3*u*u*t * b + 3*u*t*t * c + t**3 * d
                                for a, b, c, d in zip(start, handle1, handle2, end)))
        return points

    # A pair of chopsticks above the rim, with room around the iOS icon mask.
    polygon([(235, 217), (357, 91), (366, 99), (250, 217)], GOLD)
    polygon([(267, 217), (396, 119), (403, 130), (284, 217)], GOLD)
    # The level rim and curved base provide a readable silhouette in miniature.
    polygon([(93, 229), (419, 229)] +
            curve((419, 229), (413, 303), (349, 355), (282, 362)) +
            [(282, 370), (301, 376), (301, 388), (212, 388), (212, 376),
             (231, 370), (231, 362)] +
            curve((231, 362), (160, 352), (100, 304), (93, 229)), CREAM)
    # One broad brush-like line follows the side of the bowl.
    polygon(curve((121, 252), (140, 285), (171, 303), (207, 315)) +
            curve((207, 315), (164, 312), (134, 291), (121, 252)), WINE)
    return art.resize((size, size), Image.Resampling.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True, parents=True)
    make_mark(1024).save(OUT / "AppIcon-1024.png", optimize=True)
    # The storyboard center-crops a square for portrait and landscape devices.
    # Keep the symbol entirely within the central part of the launch image.
    splash = Image.new("RGB", (2732, 2732), CHARCOAL)
    mark = make_mark(710)
    splash.paste(mark, ((splash.width - mark.width) // 2, (splash.height - mark.height) // 2))
    splash.save(OUT / "Splash-2732.png", optimize=True)
