# ALAZAB public brand directory

Publish `brand/` under the existing public document root. No server runtime, database or auth required. `deploy.sh` refuses to replace an existing brand directory. It does not alter Nginx or existing /b.png and /w.png. Verify public routing separately. If an application intercepts /brand/, configure a narrowly scoped static route in the existing virtual host. No global authentication or robots settings are changed.

Example (verify actual document root first): `bash deploy.sh /var/www/core/alazab-site/public` then `python3 verify.py`.

The four enhanced logos and two previously accepted generated icons are copied byte-for-byte. Icons are not guaranteed pixel-identical to each other or the original A1 reference; no image retouching was performed here. The original spelling al-azab.co is intentional. No tax stamp, personal data or source archives are published. AI guide is a discovery aid, not a guarantee of indexing or training.
