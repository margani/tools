# Font files of fa-font-picker

All are under the SIL Open Font License 1.1 with no Reserved Font Name; the license
text of each is beside its files (`OFL.txt`). Taken 2026-12-25 from the authors' own
releases or repositories. Samim, Shabnam and Gandom also carry the Bitstream Vera license inside their files
(`Bitstream-Vera.txt`); Sahel's and Parastoo's metadata only says they are based on DejaVu.
`Apache-2.0.txt` is there where the license file says the
non-Arabic glyphs come from an Apache-licensed font.

| Folder | Source | Version | File in this repo |
|---|---|---|---|
| vazirmatn | https://github.com/rastikerdar/vazirmatn | v33.003 release | variable WOFF2 from the release, renamed |
| estedad | https://github.com/aminabedi68/Estedad | 8.5 release | variable WOFF2 from the release, renamed |
| sahel | https://github.com/rastikerdar/sahel-font | v3.4.0 release | static WOFF2 (the variable file has no Latin letters) |
| samim | https://github.com/rastikerdar/samim-font | v4.0.5 release | static WOFF2 |
| shabnam | https://github.com/rastikerdar/shabnam-font | v5.0.1 release | static WOFF2 |
| parastoo | https://github.com/rastikerdar/parastoo-font | v2.0.1 release | static WOFF2 |
| gandom | https://github.com/rastikerdar/gandom-font | v0.8 release | static WOFF2 |
| lalezar | https://github.com/BornaIz/Lalezar | master | static WOFF2 |
| markazi-text | https://github.com/BornaIz/markazitext | master | `fonts/variable/MarkaziText[wght].ttf` compressed to WOFF2 with fontTools |
| noto-naskh-arabic | https://github.com/notofonts/arabic | NotoNaskhArabic-v2.021 release | `googlefonts/variable-ttf` compressed to WOFF2 with fontTools |

Compressing with fontTools keeps every glyph; Markazi Text lost only its signature
table (`DSIG`).
