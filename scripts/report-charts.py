"""
Generate the 3 charts for the ETA validation report.
Follows typesetting/charts.md: no top/right spines, dashed grid 20% opacity,
legend without frame, palette colors only, first/last/max/min labels.
"""
import json
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np

matplotlib.font_manager.fontManager.addfont('/usr/share/fonts/truetype/chinese/NotoSansSC-Regular.ttf')
matplotlib.font_manager.fontManager.addfont('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
plt.rcParams['font.sans-serif'] = ['Noto Sans SC', 'DejaVu Sans']
plt.rcParams['axes.unicode_minus'] = False

# Cascade palette (from palette.cascade, seed 7)
ACCENT = '#87702a'
ACCENT_2 = '#3a95b4'
HEADER_FILL = '#504933'
ICON = '#8c7e52'
BORDER = '#cfcab8'
TEXT_PRIMARY = '#1c1c1a'
TEXT_MUTED = '#78766f'

OUT = '/home/z/my-project/download/report-assets'
import os
os.makedirs(OUT, exist_ok=True)

with open('/home/z/my-project/download/eta-year-simulation-results.json') as f:
    R = json.load(f)['results']

def style_axes(ax):
    ax.spines['top'].set_visible(False)
    ax.spines['right'].set_visible(False)
    ax.spines['left'].set_color(BORDER)
    ax.spines['bottom'].set_color(BORDER)
    ax.tick_params(colors=TEXT_MUTED, labelsize=10)
    ax.grid(True, linestyle='--', alpha=0.2, linewidth=0.5, color=TEXT_MUTED)
    ax.set_axisbelow(True)

# ─── Chart 1: join-now WAPE by scenario (horizontal grouped bars) ──────────
fig, ax = plt.subplots(figsize=(7.6, 5.4), constrained_layout=True)
names = [r['scenario'] for r in R][::-1]
engine = [r['joiner']['wape'] for r in R][::-1]
legacy = [r['legacyJoiner']['wape'] for r in R][::-1]
naive = [r['naiveJoiner']['wape'] for r in R][::-1]

y = np.arange(len(names))
h = 0.26
b1 = ax.barh(y + h, engine, h, color=ACCENT, label='BLASTI engine (v2)', edgecolor='none')
b2 = ax.barh(y, legacy, h, color=HEADER_FILL, label='Legacy closed-form', edgecolor='none')
b3 = ax.barh(y - h, naive, h, color=BORDER, label='Naive formula', edgecolor='none')
ax.set_yticks(y)
ax.set_yticklabels(names, fontsize=10, color=TEXT_PRIMARY)
ax.set_xlabel('Wait prediction error (WAPE %, lower is better)', fontsize=10, color=TEXT_PRIMARY)
ax.set_xlim(0, 118)
style_axes(ax)
ax.grid(axis='y', visible=False)
for bars, vals in ((b1, engine), (b2, legacy), (b3, naive)):
    for bar, v in zip(bars, vals):
        ax.text(v + 1.2, bar.get_y() + bar.get_height() / 2, f'{v:.0f}',
                va='center', fontsize=8, color=TEXT_MUTED)
ax.legend(loc='lower right', frameon=False, fontsize=10, handlelength=1.2,
          bbox_to_anchor=(1.0, 0.02))
fig.savefig(f'{OUT}/chart_wape.png', dpi=200)
plt.close(fig)

# ─── Chart 2: learning curves (4-week moving MAE) with drift marker ────────
fig, ax = plt.subplots(figsize=(7.6, 4.2), constrained_layout=True)

def smooth(vals, w=4):
    out = []
    for i in range(len(vals)):
        lo = max(0, i - w + 1)
        window = [v for v in vals[lo:i + 1] if v is not None]
        out.append(np.mean(window) if window else np.nan)
    return out

series = [
    ('baseline', ACCENT, '-'),
    ('drift-slowdown', SEM_ERR := '#92453e', '-'),
    ('drift-speedup', ACCENT_2, '-'),
]
for name, color, ls in series:
    r = next(x for x in R if x['scenario'] == name)
    wk = r['weeklyMae'][:52]
    sm = smooth(wk)
    weeks = [i + 1 for i, v in enumerate(sm) if v is not None]
    vals = [v for v in sm if v is not None]
    ax.plot(weeks, vals, color=color, linewidth=2.4, label=name, linestyle=ls)
    ax.fill_between(weeks, vals, 0, color=color, alpha=0.10)
    # first/last/max labels only (charts.md Strategy A)
    ax.plot([weeks[0], weeks[-1]], [vals[0], vals[-1]], 'o', color=color, markersize=4)
    ax.annotate(f'{vals[0]:.1f}', (weeks[0], vals[0]), textcoords='offset points',
                xytext=(-2, 7), fontsize=8, color=color)
    ax.annotate(f'{vals[-1]:.1f}', (weeks[-1], vals[-1]), textcoords='offset points',
                xytext=(4, -1), fontsize=8, color=color)

ax.axvline(26, color=TEXT_MUTED, linestyle='--', linewidth=1.1, alpha=0.65)
ax.text(26.4, ax.get_ylim()[1] * 0.92, 'regime change (day 183)', fontsize=8.5,
        color=TEXT_MUTED)
ax.set_xlabel('Week of the year', fontsize=10, color=TEXT_PRIMARY)
ax.set_ylabel('Join-now P50 MAE (min), 4-week moving avg', fontsize=10, color=TEXT_PRIMARY)
ax.set_xlim(1, 52)
style_axes(ax)
ax.legend(loc='upper left', frameon=False, fontsize=10, handlelength=1.4)
fig.savefig(f'{OUT}/chart_learning.png', dpi=200)
plt.close(fig)

# ─── Chart 3: P10-P90 coverage by scenario vs 80% target ───────────────────
fig, ax = plt.subplots(figsize=(7.6, 3.6), constrained_layout=True)
names2 = [r['scenario'] for r in R]
cov = [r['joiner']['coverage'] for r in R]
colors_pts = [ACCENT if c >= 60 else '#a18347' for c in cov]
x = np.arange(len(names2))
bars = ax.bar(x, cov, 0.62, color=colors_pts, edgecolor='none')
ax.axhline(80, color=HEADER_FILL, linestyle='--', linewidth=1.2, alpha=0.8)
ax.text(len(names2) - 0.4, 81.5, 'ideal 80%', fontsize=8.5, color=HEADER_FILL,
        ha='right')
ax.set_xticks(x)
ax.set_xticklabels(names2, rotation=32, ha='right', fontsize=9, color=TEXT_PRIMARY)
ax.set_ylabel('P10-P90 coverage (%)', fontsize=10, color=TEXT_PRIMARY)
ax.set_ylim(0, 100)
style_axes(ax)
ax.grid(axis='x', visible=False)
for bar, c in zip(bars, cov):
    ax.text(bar.get_x() + bar.get_width() / 2, c + 2, f'{c:.0f}', ha='center',
            fontsize=8, color=TEXT_MUTED)
fig.savefig(f'{OUT}/chart_coverage.png', dpi=200)
plt.close(fig)

print('charts saved to', OUT)
