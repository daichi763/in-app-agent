#!/usr/bin/env bash
# ミモのキャラクターの素材（design/mimo-b2 の 512px の透過 WebM）から、画面部品が読む素材を作る。
#   service/public/mimo-char/b2/<動き>.webm … 透過の WebM（Chrome・Edge・Firefox）。160px
#   service/public/mimo-char/b2/<動き>.webp … 動く WebP（Safari。WebM の透過を出せないため）。128px・12コマ/秒
#   service/public/mimo-char/b2/still.png  … 止まった絵（読み込み中と、動きを減らす設定のとき）
# キャラクターが入る範囲（全部の動きを合わせた範囲は x 89〜438・y 38〜448）を 420px の正方形で切り出してから縮める。
# 使い方: bash scripts/build-mascot.sh（ffmpeg が要る）
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=design/mimo-b2
OUT=service/public/mimo-char/b2
CROP="crop=420:420:53:33"
mkdir -p "$OUT"
for f in "$SRC"/mimoB2_*.webm; do
  n=$(basename "$f" .webm); n=${n#mimoB2_}
  case $n in idle|think|talk|sleep|walk) loop=0 ;; *) loop=1 ;; esac
  ffmpeg -v error -y -c:v libvpx-vp9 -i "$f" -vf "$CROP,scale=160:160:flags=lanczos,format=yuva420p" \
    -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf 32 -auto-alt-ref 0 -row-mt 1 -an "$OUT/$n.webm"
  ffmpeg -v error -y -c:v libvpx-vp9 -i "$f" -vf "$CROP,scale=128:128:flags=lanczos,fps=12,format=rgba" \
    -c:v libwebp_anim -q:v 70 -compression_level 6 -loop "$loop" "$OUT/$n.webp"
done
ffmpeg -v error -y -c:v libvpx-vp9 -i "$SRC/mimoB2_idle.webm" -vf "$CROP,scale=160:160:flags=lanczos,format=rgba" -frames:v 1 "$OUT/still.png"
ls -l "$OUT"
