"""Draw Enkai's approved calendar-tile iOS artwork with Python 3 and Pillow."""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter


OUT = Path(__file__).resolve().parents[1] / "native" / "ios-art"
CHARCOAL = "#171b19"
CREAM = "#f8efe6"
GOLD = "#c9a463"
PLUM = "#7a2e4a"
RING = "#283b30"
SCALE = 3  # Draw in 1024-unit design space and downsample for smooth edges.


def scaled(coords):
    return tuple(round(value * SCALE) for value in coords)


def silhouette(draw, start, segments):
    """Fill a gold path. Each segment is a line endpoint or a cubic Bézier."""
    points = [scaled(start)]
    x, y = start
    for segment in segments:
        if len(segment) == 2:
            x, y = segment
            points.append(scaled(segment))
            continue
        cx1, cy1, cx2, cy2, end_x, end_y = segment
        for step in range(1, 33):
            t = step / 32
            u = 1 - t
            points.append(scaled((
                u**3 * x + 3*u*u*t * cx1 + 3*u*t*t * cx2 + t**3 * end_x,
                u**3 * y + 3*u*u*t * cy1 + 3*u*t*t * cy2 + t**3 * end_y,
            )))
        x, y = end_x, end_y
    draw.polygon(points, fill=GOLD)


def draw_calendar():
    art = Image.new("RGB", (1024 * SCALE, 1024 * SCALE), CHARCOAL)
    draw = ImageDraw.Draw(art)
    draw.rounded_rectangle(scaled((241, 267, 783, 803)), radius=62 * SCALE, fill=CREAM)
    for x in (358, 621):
        draw.ellipse(scaled((x - 28, 285, x + 28, 340)), fill=CHARCOAL)
        draw.rounded_rectangle(scaled((x - 20, 220, x + 20, 329)), radius=20 * SCALE, fill=RING)

    # Fork: four rounded tips and three open slots flow into a single neck.
    silhouette(draw, (393, 480), [
        (399, 384), (399, 378, 405, 378, 405, 384),
        (408, 470), (408, 477, 417, 477, 417, 470),
        (421, 384), (421, 378, 427, 378, 427, 384),
        (429, 470), (429, 477, 438, 477, 438, 470),
        (441, 384), (441, 378, 447, 378, 447, 384),
        (451, 470), (451, 477, 460, 477, 460, 470),
        (462, 384), (462, 378, 468, 378, 468, 384),
        (475, 480), (477, 526, 445, 510, 444, 550),
        (443, 610, 455, 683, 459, 716),
        (462, 740, 450, 754, 434, 754),
        (418, 754, 407, 740, 410, 716),
        (414, 679, 425, 604, 424, 550),
        (423, 510, 391, 526, 393, 480),
    ])

    # Knife: a straight spine, convex cutting edge, and rounded handle.
    silhouette(draw, (599, 390), [
        (599, 579),
        (599, 629, 605, 679, 609, 718),
        (612, 741, 601, 754, 585, 754),
        (570, 754, 560, 740, 562, 720),
        (565, 681, 573, 621, 572, 589),
        (572, 564, 553, 564, 550, 539),
        (543, 497, 553, 414, 578, 386),
        (587, 374, 599, 376, 599, 390),
    ])

    badge = (664, 168, 904, 408)
    shadow = Image.new("L", art.size)
    left, top, right, bottom = badge
    ImageDraw.Draw(shadow).ellipse(scaled((left, top + 7, right, bottom + 7)), fill=62)
    art.paste(CHARCOAL, (0, 0, *art.size), shadow.filter(ImageFilter.GaussianBlur(8 * SCALE)))
    draw.ellipse(scaled(badge), fill=PLUM)
    bolt = [(813, 205), (791, 274), (838, 274), (753, 372), (775, 303), (728, 303)]
    draw.polygon([scaled(point) for point in bolt], fill=CREAM)
    return art


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True, parents=True)
    art = draw_calendar()
    art.resize((1024, 1024), Image.Resampling.LANCZOS).save(OUT / "AppIcon-1024.png", optimize=True)

    # Center the whole visible mark, including the overhanging badge.
    bounds = ImageChops.difference(art, Image.new("RGB", art.size, CHARCOAL)).getbbox()
    mark = art.crop(bounds)
    mark.thumbnail((760, 760), Image.Resampling.LANCZOS)
    splash = Image.new("RGB", (2732, 2732), CHARCOAL)
    splash.paste(mark, ((splash.width - mark.width) // 2, (splash.height - mark.height) // 2))
    splash.save(OUT / "Splash-2732.png", optimize=True)
