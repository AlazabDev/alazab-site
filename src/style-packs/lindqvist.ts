import type { SitePack } from "./types";

export const lindqvist: SitePack = {
  "label": "RS Alazab",
  "previewColor": "#161614",
  "colors": [
    "#161614",
    "#faf8f4",
    "#efebe3",
    "#efebe3"
  ],
  "colorTokens": {
    "primary": "#161614",
    "primaryForeground": "#faf8f4",
    "background": "#faf8f4",
    "foreground": "#161614",
    "secondary": "#efebe3",
    "secondaryForeground": "#161614",
    "accent": "#efebe3",
    "accentForeground": "#161614",
    "muted": "#efebe3",
    "mutedForeground": "color-mix(in srgb, #161614 62%, transparent)",
    "card": "#faf8f4",
    "cardForeground": "#161614",
    "popover": "#faf8f4",
    "popoverForeground": "#161614",
    "destructive": "oklch(0.577 0.245 27.325)",
    "destructiveForeground": "#faf8f4",
    "border": "color-mix(in srgb, #161614 18%, transparent)",
    "input": "color-mix(in srgb, #161614 18%, transparent)",
    "ring": "#161614"
  },
  "font": {
    "heading": {
      "family": "IBM Plex Sans Arabic",
      "url": "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap"
    },
    "body": {
      "family": "IBM Plex Sans Arabic",
      "url": "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap"
    }
  },
  "typeset": {
    "name": "ibm-plex-sans-arabic",
    "category": "sans-serif",
    "basePx": 16,
    "maxPageWidth": "1400px",
    "roles": {
      "heading": {
        "family": "IBM Plex Sans Arabic",
        "url": "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap",
        "weight": 300,
        "lineHeight": "0.95em",
        "letterSpacing": "-0.02em",
        "textTransform": "none"
      },
      "body": {
        "family": "IBM Plex Sans Arabic",
        "url": "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap",
        "weight": 400,
        "lineHeight": "1.4em",
        "letterSpacing": "0em",
        "textTransform": "none"
      },
      "meta": {
        "family": "IBM Plex Sans Arabic",
        "url": "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@300;400;500;600;700&display=swap",
        "weight": 500,
        "lineHeight": "1em",
        "letterSpacing": "0.12em",
        "textTransform": "uppercase"
      }
    },
    "scale": {
      "heading1": 6,
      "heading2": 4,
      "heading3": 3.9,
      "heading4": 2.2,
      "largeText": 1.5,
      "smallText": 0.9
    }
  },
};

export default lindqvist;
