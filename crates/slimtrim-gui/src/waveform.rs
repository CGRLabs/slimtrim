//! egui waveform painting: exact peak envelope + RMS core, ruler, selection, fades, playhead.

use egui::{Color32, Painter, Pos2, Rect, Stroke, Vec2};
use slimtrim_core::{AudioBuffer, WaveformPyramid};

pub const RULER_H: f32 = 22.0;

#[derive(Clone, Copy, Debug)]
pub struct WaveView {
    pub start: usize,
    pub samples_per_pixel: f64,
}

impl Default for WaveView {
    fn default() -> Self {
        Self {
            start: 0,
            samples_per_pixel: 0.02,
        }
    }
}

impl WaveView {
    pub fn fit(buf: &AudioBuffer, width: f32) -> Self {
        let spp = (buf.frames().max(1) as f64 / width.max(1.0) as f64).max(0.02);
        Self {
            start: 0,
            samples_per_pixel: spp,
        }
    }

    pub fn end(&self, width: f32) -> usize {
        (self.start as f64 + self.samples_per_pixel * width.max(0.0) as f64) as usize
    }

    pub fn sample_at_x(&self, x: f32, rect: Rect) -> usize {
        let dx = (x - rect.left()).max(0.0) as f64;
        (self.start as f64 + dx * self.samples_per_pixel) as usize
    }

    pub fn x_at_sample(&self, sample: usize, rect: Rect) -> f32 {
        rect.left() + ((sample as f64 - self.start as f64) / self.samples_per_pixel) as f32
    }
}

/// "Nice" tick step in samples so labels stay readable at any zoom.
pub fn ruler_step(spp: f64, sample_rate: u32, min_px: f32) -> f64 {
    let min_samples = (min_px as f64 * spp).max(1.0);
    let nice = [
        1.0, 2.0, 5.0, 10.0, 20.0, 50.0, 100.0, 200.0, 500.0,
        1000.0, 2000.0, 5000.0, 10_000.0, 15_000.0, 30_000.0,
        60_000.0, 120_000.0, 300_000.0, 600_000.0, 900_000.0,
        1_800_000.0, 3_600_000.0,
    ];
    for step in nice {
        let base = step * (sample_rate as f64 / 1000.0);
        let scaled = scale_to_min(base, min_samples);
        if scaled >= min_samples {
            return scaled;
        }
    }
    scale_to_min(sample_rate as f64 * 3600.0, min_samples)
}

fn scale_to_min(base: f64, min: f64) -> f64 {
    let mut v = base;
    while v < min {
        v *= 10.0;
    }
    v
}

pub fn format_time(sample: usize, sample_rate: u32, step: f64) -> String {
    let secs = sample as f64 / sample_rate.max(1) as f64;
    let mins = (secs / 60.0).floor() as u64;
    let s = secs - mins as f64 * 60.0;
    if step < sample_rate as f64 * 0.001 && sample_rate > 0 {
        // Sub-millisecond precision at sample level
        format!("{}:{:09.6}", mins, s)
    } else if step < sample_rate as f64 {
        format!("{}:{:06.3}", mins, s)
    } else {
        format!("{}:{:02.0}", mins, s)
    }
}

pub struct WaveColors {
    pub bg: Color32,
    pub ruler_bg: Color32,
    pub grid: Color32,
    pub ruler_text: Color32,
    pub wave: Color32,
    pub wave_rms: Color32,
    pub wave_out: Color32,
    pub selection_fill: Color32,
    pub selection_edge: Color32,
    pub playhead: Color32,
}

impl WaveColors {
    pub fn dark() -> Self {
        Self {
            bg: Color32::from_rgb(20, 24, 29),
            ruler_bg: Color32::from_rgb(26, 31, 38),
            grid: Color32::from_rgb(42, 49, 58),
            ruler_text: Color32::from_rgb(150, 162, 176),
            wave: Color32::from_rgb(45, 200, 190),
            wave_rms: Color32::from_rgb(100, 235, 225),
            wave_out: Color32::from_rgb(24, 42, 46),
            selection_fill: Color32::from_rgba_unmultiplied(245, 178, 66, 26),
            selection_edge: Color32::from_rgb(245, 178, 66),
            playhead: Color32::from_rgb(255, 196, 92),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn paint(
    painter: &Painter,
    rect: Rect,
    buf: &AudioBuffer,
    pyramid: &WaveformPyramid,
    view: WaveView,
    selection: Option<(usize, usize)>,
    playhead: Option<usize>,
    fade_in_ms: f32,
    fade_out_ms: f32,
    hover_x: Option<f32>,
) {
    let c = WaveColors::dark();
    painter.rect_filled(rect, 0.0, c.bg);
    let ruler = Rect::from_min_max(rect.min, Pos2::new(rect.max.x, rect.min.y + RULER_H));
    let body = Rect::from_min_max(Pos2::new(rect.min.x, ruler.max.y), rect.max);
    painter.rect_filled(ruler, 0.0, c.ruler_bg);
    painter.line_segment(
        [Pos2::new(rect.min.x, ruler.max.y), Pos2::new(rect.max.x, ruler.max.y)],
        Stroke::new(1.0_f32, c.grid),
    );

    let width = rect.width();
    let mid_y = body.center().y;
    let half_h = (body.height() / 2.0 - 6.0).max(4.0);
    let end = view.end(width).min(buf.frames());
    let cols = pyramid.range(view.start, end, width as usize);

    // Ruler ticks and grid
    let step = ruler_step(view.samples_per_pixel, buf.sample_rate, 80.0);
    let first_tick = ((view.start as f64 / step).ceil() * step) as usize;
    let mut tick = first_tick;
    while tick <= end {
        let x = view.x_at_sample(tick, rect);
        if x > rect.max.x {
            break;
        }
        painter.line_segment(
            [Pos2::new(x, ruler.max.y - 8.0), Pos2::new(x, ruler.max.y)],
            Stroke::new(1.0_f32, c.ruler_text),
        );
        painter.line_segment(
            [Pos2::new(x, body.min.y), Pos2::new(x, body.max.y)],
            Stroke::new(1.0_f32, c.grid),
        );
        painter.text(
            Pos2::new(x + 3.0, ruler.min.y + 3.0),
            egui::Align2::LEFT_TOP,
            format_time(tick, buf.sample_rate, step),
            egui::FontId::monospace(10.0),
            c.ruler_text,
        );
        tick += step as usize;
    }

    // Zero line
    painter.line_segment(
        [Pos2::new(body.min.x, mid_y), Pos2::new(body.max.x, mid_y)],
        Stroke::new(1.0_f32, c.grid),
    );

    // Selection dimming outside + fill inside
    if let Some((s, e)) = selection {
        let (s, e) = (s.min(e), s.max(e));
        let sx = view.x_at_sample(s, rect).clamp(rect.min.x, rect.max.x);
        let ex = view.x_at_sample(e, rect).clamp(rect.min.x, rect.max.x);
        painter.rect_filled(
            Rect::from_min_max(Pos2::new(rect.min.x, body.min.y), Pos2::new(sx, body.max.y)),
            0.0,
            c.wave_out,
        );
        painter.rect_filled(
            Rect::from_min_max(Pos2::new(ex, body.min.y), Pos2::new(rect.max.x, body.max.y)),
            0.0,
            c.wave_out,
        );
        painter.rect_filled(
            Rect::from_min_max(Pos2::new(sx, body.min.y), Pos2::new(ex, body.max.y)),
            0.0,
            c.selection_fill,
        );
        for x in [sx, ex] {
            painter.line_segment(
                [Pos2::new(x, ruler.min.y), Pos2::new(x, body.max.y)],
                Stroke::new(2.0_f32, c.selection_edge),
            );
        }
    }

    // Fade ramps drawn over the waveform body
    if let Some((s, e)) = selection {
        let sx = view.x_at_sample(s, rect);
        let ex = view.x_at_sample(e, rect);
        let fade_in_px =
            (fade_in_ms as f64 / 1000.0 * buf.sample_rate as f64 / view.samples_per_pixel) as f32;
        let fade_out_px =
            (fade_out_ms as f64 / 1000.0 * buf.sample_rate as f64 / view.samples_per_pixel) as f32;
        if fade_in_px > 1.0 {
            painter.line_segment(
                [Pos2::new(sx, body.max.y - 2.0), Pos2::new(sx + fade_in_px, body.min.y + 2.0)],
                Stroke::new(1.5_f32, c.selection_edge),
            );
        }
        if fade_out_px > 1.0 {
            painter.line_segment(
                [Pos2::new(ex - fade_out_px, body.min.y + 2.0), Pos2::new(ex, body.max.y - 2.0)],
                Stroke::new(1.5_f32, c.selection_edge),
            );
        }
    }

    // Peak envelope + RMS core, exact per pixel column
    for (x, col) in cols.iter().enumerate() {
        let px = rect.min.x + x as f32 + 0.5;
        if px > rect.max.x {
            break;
        }
        let top = mid_y - col.max * half_h;
        let bottom = mid_y - col.min * half_h;
        painter.line_segment(
            [Pos2::new(px, top), Pos2::new(px, bottom.max(top + 1.0))],
            Stroke::new(1.0_f32, c.wave),
        );
        let rms = col.rms * half_h;
        painter.line_segment(
            [Pos2::new(px, mid_y - rms), Pos2::new(px, mid_y + rms)],
            Stroke::new(1.0_f32, c.wave_rms),
        );
    }

    // Hover and playhead
    if let Some(hx) = hover_x {
        painter.line_segment(
            [Pos2::new(hx, body.min.y), Pos2::new(hx, body.max.y)],
            Stroke::new(1.0_f32, c.grid),
        );
    }
    if let Some(ph) = playhead {
        let x = view.x_at_sample(ph, rect);
        if (rect.min.x..=rect.max.x).contains(&x) {
            painter.line_segment(
                [Pos2::new(x, ruler.min.y), Pos2::new(x, body.max.y)],
                Stroke::new(1.5_f32, c.playhead),
            );
        }
    }
    let _ = Vec2::ZERO;
}
