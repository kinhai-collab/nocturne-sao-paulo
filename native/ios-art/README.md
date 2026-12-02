# Candidate Enkai iOS artwork

Kin’s approval is pending. Review the bowl and chopsticks at home-screen size and on the launch screen before signing a build for distribution. The source uses Enkai’s charcoal background, Supper Club wine and cream, and After Hours gold. Both PNGs are opaque RGB squares with room for the iOS icon mask or launch-screen crop.

From the repository root, run `python scripts/make-ios-art.py` with Python 3 and Pillow available. The generator draws the mark locally and uses no fonts or downloaded artwork. It writes `AppIcon-1024.png` (1024 × 1024) and `Splash-2732.png` (2732 × 2732) here. The native build copies the PNGs directly and does not require Pillow.
