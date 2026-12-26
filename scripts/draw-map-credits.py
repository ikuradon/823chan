"""雨雲・ひまわり画像に載せる出典を、文字の輪郭のSVGとして src/data/map-credits.ts に書き出す。

実行環境に日本語fontがなくても描けるよう、文言を変えるときだけ手元で実行する。
usage: python scripts/draw-map-credits.py <NotoSansCJK-Medium.ttc>   （要 fonttools）
"""

import sys

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.ttLib import TTCollection

SIZE = 17
LINE_HEIGHT = 25
PADDING = 8
CREDITS = {
    "RADAR_CREDIT": [
        "気象庁「雨雲の動き」(https://www.jma.go.jp/bosai/nowc/) と",
        "国土地理院「地理院タイル」(https://maps.gsi.go.jp/development/ichiran.html) を加工して作成",
    ],
    "HIMAWARI_CREDIT": [
        "気象庁「気象衛星ひまわり」(https://www.jma.go.jp/bosai/map.html#contents=himawari) を加工して作成",
    ],
}

fonts = TTCollection(sys.argv[1]).fonts
font = next(f for f in fonts if f["name"].getDebugName(1).startswith("Noto Sans CJK JP"))
glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
scale = SIZE / font["head"].unitsPerEm


def draw(lines):
    # 同じ文字は1回だけ定義して使い回す
    shapes, uses, width = {}, "", 0
    for index, line in enumerate(lines):
        x, y = PADDING, PADDING + LINE_HEIGHT * index + SIZE
        for character in line:
            glyph = glyphs[cmap[ord(character)]]
            if character not in shapes:
                pen = SVGPathPen(glyphs, lambda value: str(round(value)))
                glyph.draw(pen)
                shapes[character] = f'<path id="g{len(shapes)}" d="{pen.getCommands()}"/>'
            number = list(shapes).index(character)
            uses += (
                f'<use href="#g{number}" '
                f'transform="matrix({scale:g} 0 0 {-scale:g} {x:.1f} {y})"/>'
            )
            x += glyph.width * scale
        width = max(width, x)
    width, height = round(width + PADDING), LINE_HEIGHT * len(lines) + PADDING * 2 - 4
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}">'
        f'<defs>{"".join(shapes.values())}</defs>'
        f'<rect width="{width}" height="{height}" fill="#fff" fill-opacity=".8"/>'
        f'<g fill="#222">{uses}</g></svg>'
    )


with open("src/data/map-credits.ts", "w", encoding="utf-8") as file:
    file.write("// scripts/draw-map-credits.py が作るfile。直接は編集しない。\n")
    file.write("// 文字の形はNoto Sans CJK JPの輪郭。SIL Open Font License 1.1（docs/licenses/noto-sans-cjk.txt）\n")
    file.write(f"// {font['name'].getDebugName(0)}\n")
    for name, lines in CREDITS.items():
        file.write("\n" + "".join(f"// {line}\n" for line in lines))
        file.write(f"export const {name} =\n  '{draw(lines)}'\n")
