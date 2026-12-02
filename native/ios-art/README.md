# Approved Enkai iOS artwork

Kin approved the cream calendar tile with gold utensils and a plum lightning badge at 12:50 PM PT on December 2, 2026, after rejecting the rice-bowl candidate.

Both PNGs are opaque RGB images with a full-bleed Enkai charcoal (`#171b19`) background.

- `AppIcon-1024.png` is a 1024 × 1024 square. The tile, rings, and badge sit inside the margin for the iOS icon mask.
- `Splash-2732.png` is a 2732 × 2732 launch image with the same mark centered at 760 pixels wide.

From the repository root, run `python scripts/make-ios-art.py` with Python 3 and Pillow. The generator draws both images from geometric shapes offline. The native build uses the PNGs directly.
