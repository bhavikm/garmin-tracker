"""Private weekly charts for Markdown and HTML mail, drawn from the same evidence."""

from datetime import date

from archive_io import private_write

# Key, display name, default source, colour. No free text from the archive goes into markup.
SERIES = (
    ("steps", "Daily steps", "daily", "#00796d"),
    ("sleep_hours", "Sleep · h:mm", "sleep", "#425ac2"),
    ("sleep_score", "Sleep score (0–100)", "sleep", "#98539a"),
)
INK = "#152d41"
MUTED = "#506579"
NOTE = "* Partial reading, shown without a bar.   — No reading."


def value_label(key, value):
    if value is None:
        return "—"
    if key == "sleep_hours":
        # Undo floating-point noise at the half-minute boundary of a median.
        seconds = round(value * 3600, 6)
        hours, minutes = divmod(int((seconds + 30) // 60), 60)
        return f"{hours}:{minutes:02d}"
    if key == "steps":
        return f"{int(value + 0.5):,}"
    return f"{value:g}"


def chart_data(packet):
    for key, title, source, color in SERIES:
        comp = packet["comparisons"][key]
        current = comp["collected_after_day_end"]
        prior = comp["prior_28_days"]
        if comp["comparison_available"]:
            caption = (
                f"Median {value_label(key, current['median'])} (n={current['n']})"
                f"  ·  Prior {value_label(key, prior['median'])} (n={prior['n']})"
            )
        else:
            caption = f"{current['n']} complete · {prior['n']} prior · Too few to compare"

        points = []
        for row in packet["target_days"]:
            day = date.fromisoformat(row["day"])
            kind = row.get("metric_source_kinds", {}).get(key, source)
            partial = row[key] is not None and kind in row["collected_before_day_end"]
            label = value_label(key, row[key]) + ("*" if partial else "")
            points.append((f"{day:%a} {day.day}", label, None if partial else row[key]))
        # Zero-based bars. Provisional values never set the scale or contribute to medians.
        scale = 100 if key == "sleep_score" else max(1, *(v or 0 for _, _, v in points))
        bars = [(day, label, round(76 * (v or 0) / scale)) for day, label, v in points]
        yield title, color, caption, bars


def svg_chart(dates, charts):
    parts = [
        (
            '<svg xmlns="http://www.w3.org/2000/svg" width="700" height="738" '
            'viewBox="0 0 700 738" role="img">'
        ),
        f"<title>Daily steps, sleep duration and sleep score · {dates}</title>",
        '<rect width="700" height="738" fill="#f4f7fa" rx="18"/>',
        '<g font-family="Arial, sans-serif">',
    ]

    def text(x, y, value, size=14, fill=MUTED, weight=400, anchor="start"):
        parts.append(
            f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" '
            f'text-anchor="{anchor}" fill="{fill}">{value}</text>'
        )

    text(28, 35, "WEEK IN VIEW", 14, INK, 700)
    text(672, 35, dates, 14, anchor="end")
    for i, (title, color, caption, bars) in enumerate(charts):
        top = 54 + i * 211
        parts.append(f'<rect x="14" y="{top}" width="672" height="199" rx="12" fill="white"/>')
        text(34, top + 33, title, 20, color, 700)
        text(664, top + 32, caption, 16, anchor="end")
        base = top + 153
        parts.append(f'<path d="M34 {base}h632" stroke="#cad6e1"/>')
        for j, (day, label, height) in enumerate(bars):
            x = 80 + j * 90
            if height:
                parts.append(
                    f'<rect x="{x - 23}" y="{base - height}" width="46" height="{height}" '
                    f'rx="4" fill="{color}"/>'
                )
            text(x, base - height - 10, label, 17, INK, 700, "middle")
            text(x, base + 28, day, 15, anchor="middle")
    text(28, 713, NOTE, 15)
    return "".join(parts) + "</g></svg>\n"


def email_chart(dates, charts):
    # Native table cells and text survive blocked images. No scripts, URLs or attachments.
    table = 'role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"'
    parts = [
        (
            f'<div style="max-width:620px;font:14px Arial,sans-serif;color:{INK};'
            'background:#f4f7fa;padding:10px;border-radius:12px;margin:16px 0">'
        ),
        '<div style="padding:4px 2px 0"><b>Week in view</b></div>',
        f'<div style="font-size:12px;color:{MUTED};padding:4px 2px">{dates}</div>',
    ]
    for title, color, caption, bars in charts:
        parts.extend(
            [
                '<div style="margin-top:8px;padding:10px 4px;background:#ffffff;border-radius:8px">',
                f'<div style="padding-left:6px;color:{color};font-size:16px"><b>{title}</b></div>',
                f'<div style="padding:4px 6px;color:{MUTED};font-size:12px">{caption}</div>',
                f'<table {table} style="table-layout:fixed;text-align:center;font-size:12px"><tr>',
            ]
        )
        for day, label, height in bars:
            parts.append(
                '<td valign="bottom" align="center" height="102" '
                f'style="border-bottom:1px solid #cad6e1;line-height:22px"><b>{label}</b>'
            )
            if height:
                parts.append(
                    f'<div style="width:54%;height:{height}px;background-color:{color};'
                    'border-radius:3px 3px 0 0;font-size:0;line-height:0">&#160;</div>'
                )
            parts.append("</td>")
        parts.append("</tr><tr>")
        for day, _, _ in bars:
            parts.append(f'<td style="padding-top:6px;color:{MUTED};font-size:11px">{day}</td>')
        parts.append("</tr></table></div>")
    parts.append(
        f'<div style="font-size:12px;color:{MUTED};padding:10px 2px 2px">{NOTE}</div></div>'
    )
    return "".join(parts)


def write_charts(path, packet):
    if packet["period"] != "weekly":
        return {}

    def period(prefix):
        start = date.fromisoformat(packet[prefix + "_start"])
        end = date.fromisoformat(packet[prefix + "_end"])
        first = str(start.day)
        if (start.month, start.year) != (end.month, end.year):
            first += f" {start:%b}"
        if start.year != end.year:
            first += f" {start.year}"
        return f"{first}–{end.day} {end:%b %Y}"

    dates = f"{period('target')}  ·  Prior 28 days  {period('baseline')}"
    charts = list(chart_data(packet))
    image = path.with_suffix(".svg")
    email = path.with_suffix(".email.html")
    private_write(image, svg_chart(dates, charts).encode())
    private_write(email, email_chart(dates, charts).encode("ascii", "xmlcharrefreplace"))
    return {
        "chart_file": str(image),
        "chart_markdown": f"![Daily steps, sleep duration and sleep score]({image.name})",
        "email_chart_file": str(email),
    }
