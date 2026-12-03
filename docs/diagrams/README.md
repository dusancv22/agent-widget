# Diagrams

`architecture.html` is the source of the "How it works" picture in the main README. It is one self-contained page: HTML, CSS and inline SVG, with no files or fonts to download. It is drawn in the widget's own font (Bahnschrift, which comes with Windows) and colours, and follows the prefers-color-scheme setting, so the same page gives the light and the dark picture.

## Render it

From the project folder, with Playwright's Chromium installed (`npx playwright@1.63.0 install chromium`, once):

```powershell
npx playwright@1.63.0 screenshot --device="Desktop Chrome HiDPI" --viewport-size=800,692 --color-scheme=light --full-page docs/diagrams/architecture.html docs/images/architecture-light.png
npx playwright@1.63.0 screenshot --device="Desktop Chrome HiDPI" --viewport-size=800,692 --color-scheme=dark --full-page docs/diagrams/architecture.html docs/images/architecture-dark.png
```

"Desktop Chrome HiDPI" sets a device scale factor of 2, so each picture is 1600 px wide. Render on Windows, so Bahnschrift is available. When you change the page, keep its height and `--viewport-size` the same, keep every text at 14 px or larger, and keep each PNG under 400 KB.

## Credits

The icons are from [Lucide](https://lucide.dev) (ISC license, copyright Lucide Icons and Contributors), copied from `lucide-react` 1.41.0 into the page as inline SVG: message-square-code, square-terminal, server, monitor, bot, door-closed, smartphone, lock and cloud.
