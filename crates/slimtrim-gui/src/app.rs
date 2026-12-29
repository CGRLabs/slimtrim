//! Main eframe application: menubar, toolbar, waveform, inspector, statusbar.

use std::path::PathBuf;

use egui::{Align2, Key, PointerButton, Sense};
use slimtrim_core::{Analysis, Document, WaveformPyramid, analyze, decode_file, encode::BitDepth, encode_wav_to_file};

use crate::playback::Playback;
use crate::waveform::{WaveView, paint};

pub mod fades {
    /// Linear fade-in / fade-out gain for frame `i` of `frames`.
    pub fn gain_at(i: usize, frames: usize, fade_in: usize, fade_out: usize) -> f32 {
        let mut g = 1.0_f32;
        if fade_in > 0 && i < fade_in {
            g = g.min(i as f32 / fade_in as f32);
        }
        if fade_out > 0 && i + fade_out >= frames {
            let remaining = frames.saturating_sub(i);
            g = g.min(remaining as f32 / fade_out as f32);
        }
        g.clamp(0.0, 1.0)
    }
}

enum DragKind {
    Select { anchor: usize },
    ResizeStart,
    ResizeEnd,
    Pan { last_x: f32 },
}

#[derive(Default)]
pub struct SlimTrimApp {
    doc: Option<Document>,
    pyramid: Option<WaveformPyramid>,
    analysis: Option<Analysis>,
    view: WaveView,
    selection: Option<(usize, usize)>,
    drag: Option<DragKind>,
    playing: Option<Playback>,
    status: String,
    fade_in_ms: f32,
    fade_out_ms: f32,
    show_ms: bool,
    needs_fit: bool,
}

impl SlimTrimApp {
    fn open_path(&mut self, path: PathBuf) {
        match decode_file(&path) {
            Ok(buf) => {
                self.analysis = Some(analyze(&buf));
                self.pyramid = Some(WaveformPyramid::build(&buf, 64));
                self.doc = Some(Document::new(buf));
                self.selection = None;
                self.playing = None;
                self.fade_in_ms = 0.0;
                self.fade_out_ms = 0.0;
                self.needs_fit = true;
                self.status = format!("Opened {}", path.file_name().unwrap_or_default().to_string_lossy());
            }
            Err(e) => self.status = format!("Open failed: {e}"),
        }
    }

    fn stop(&mut self) {
        self.playing = None;
    }

    fn play(&mut self) {
        let Some(doc) = &self.doc else {
            self.status = "Open an audio file first".into();
            return;
        };
        let buf = doc.current();
        let (start, end) = self.selection.unwrap_or((0, buf.frames()));
        match Playback::start(buf, start, end, self.fade_in_ms, self.fade_out_ms) {
            Ok(p) => {
                self.playing = Some(p);
                self.status = "Playing".into();
            }
            Err(e) => self.status = e,
        }
    }

    fn export_wav(&mut self) {
        let Some(doc) = &self.doc else {
            self.status = "Open an audio file first".into();
            return;
        };
        let buf = doc.current();
        let (start, end) = self.selection.unwrap_or((0, buf.frames()));
        let stem = std::path::Path::new(&buf.name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "output".into());
        let default_name = format!("{stem}-trim.wav");
        let Some(path) = rfd::FileDialog::new()
            .set_file_name(&default_name)
            .add_filter("WAV", &["wav"])
            .save_file()
        else {
            return;
        };
        let render = buf.slice(start, end);
        match encode_wav_to_file(&render, BitDepth::Pcm16, &path) {
            Ok(()) => self.status = format!("Exported {}", path.display()),
            Err(e) => self.status = format!("Export failed: {e}"),
        }
    }

    fn fit_view(&mut self, width: f32) {
        if let Some(doc) = &self.doc {
            self.view = WaveView::fit(doc.current(), width);
            self.needs_fit = false;
        }
    }

    fn zoom_at(&mut self, factor: f64, x: f32, rect: egui::Rect, width: f32) {
        let Some(doc) = &self.doc else { return };
        let frames = doc.current().frames();
        let old_spp = self.view.samples_per_pixel;
        let new_spp = (old_spp * factor).clamp(0.02, frames.max(1) as f64 / width.max(1.0) as f64);
        let dx = (x - rect.left()).max(0.0) as f64;
        let focus = self.view.start as f64 + dx * old_spp;
        let start = (focus - (focus - self.view.start as f64) * (new_spp / old_spp)).max(0.0) as usize;
        self.view = WaveView {
            start,
            samples_per_pixel: new_spp,
        };
        self.clamp_view(width, frames);
    }

    fn clamp_view(&mut self, width: f32, frames: usize) {
        let max_start = (frames as f64 - self.view.samples_per_pixel * width as f64).max(0.0) as usize;
        self.view.start = self.view.start.min(max_start);
    }

    fn handle_shortcuts(&mut self, ctx: &egui::Context) {
        if ctx.memory(|m| m.focused()).is_some() {
            return;
        }
        ctx.input(|i| {
            if i.key_pressed(Key::Space) {
                if self.playing.is_some() {
                    self.stop();
                } else {
                    self.play();
                }
            }
            if i.modifiers.command && i.key_pressed(Key::O) {
                if let Some(p) = rfd::FileDialog::new()
                    .add_filter("Audio", &["wav", "mp3", "ogg", "opus", "flac", "m4a", "aac"])
                    .pick_file()
                {
                    self.open_path(p);
                }
            }
            if i.modifiers.command && i.key_pressed(Key::Z) {
                if i.modifiers.shift {
                    self.redo();
                } else {
                    self.undo();
                }
            }
            if i.modifiers.command && i.key_pressed(Key::Y) {
                self.redo();
            }
            if i.modifiers.command && i.key_pressed(Key::A) {
                if let Some(doc) = &self.doc {
                    self.selection = Some((0, doc.current().frames()));
                }
            }
            if i.key_pressed(Key::T) {
                self.trim();
            }
            if i.key_pressed(Key::C) && !i.modifiers.command {
                self.cut();
            }
            if i.modifiers.command && i.key_pressed(Key::E) && i.modifiers.shift {
                self.export_wav();
            }
            if i.key_pressed(Key::Equals) || i.key_pressed(Key::Plus) {
                self.needs_fit = false;
                self.view.samples_per_pixel *= 0.7;
            }
            if i.key_pressed(Key::Minus) {
                self.view.samples_per_pixel *= 1.4;
            }
            if i.key_pressed(Key::Num0) {
                self.needs_fit = true;
            }
            if i.key_pressed(Key::ArrowLeft) || i.key_pressed(Key::ArrowRight) {
                self.nudge_selection(if i.key_pressed(Key::ArrowLeft) { -1 } else { 1 }, i.modifiers.shift);
            }
            if i.key_pressed(Key::Escape) {
                self.selection = None;
            }
        });
    }

    fn nudge_selection(&mut self, delta: isize, end_edge: bool) {
        let Some(doc) = &self.doc else { return };
        let frames = doc.current().frames();
        let (s, e) = self.selection.unwrap_or((0, frames));
        if end_edge {
            let ne = (e as isize + delta).clamp(s as isize, frames as isize) as usize;
            self.selection = Some((s, ne));
        } else {
            let ns = (s as isize + delta).clamp(0, e as isize) as usize;
            self.selection = Some((ns, e));
        }
    }

    fn trim(&mut self) {
        self.stop();
        let Some(doc) = &mut self.doc else { return };
        let (s, e) = self.selection.unwrap_or((0, doc.current().frames()));
        doc.trim_to(s, e);
        self.after_edit("Trimmed to selection");
    }

    fn cut(&mut self) {
        let Some((s, e)) = self.selection else {
            self.status = "Select a region to cut".into();
            return;
        };
        self.stop();
        let Some(doc) = &mut self.doc else { return };
        doc.cut(s, e);
        self.after_edit("Cut selection");
    }

    fn undo(&mut self) {
        let Some(doc) = &mut self.doc else { return };
        if doc.undo() {
            self.after_edit("Undo");
        }
    }

    fn redo(&mut self) {
        let Some(doc) = &mut self.doc else { return };
        if doc.redo() {
            self.after_edit("Redo");
        }
    }

    fn after_edit(&mut self, msg: &str) {
        let Some(doc) = &self.doc else { return };
        let buf = doc.current();
        self.analysis = Some(analyze(buf));
        self.pyramid = Some(WaveformPyramid::build(buf, 64));
        self.selection = None;
        self.needs_fit = true;
        self.status = msg.into();
    }

    fn drop_files(&mut self, ctx: &egui::Context) {
        let dropped: Vec<PathBuf> = ctx.input(|i| {
            i.raw
                .dropped_files
                .iter()
                .filter_map(|f| f.path.clone())
                .collect()
        });
        if let Some(path) = dropped.into_iter().next() {
            self.open_path(path);
        }
    }
}

impl eframe::App for SlimTrimApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.drop_files(ctx);
        self.handle_shortcuts(ctx);
        if let Some(p) = &self.playing {
            if p.is_finished() {
                self.playing = None;
                self.status = "Stopped".into();
            }
        }

        let playhead = self.playing.as_ref().and_then(|p| p.position());

        egui::TopBottomPanel::top("menubar").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(egui::RichText::new("SlimTrim").strong().color(egui::Color32::from_rgb(45, 200, 190)));
                ui.separator();
                if ui.button("Open…").clicked() {
                    if let Some(p) = rfd::FileDialog::new()
                        .add_filter("Audio", &["wav", "mp3", "ogg", "opus", "flac", "m4a", "aac"])
                        .pick_file()
                    {
                        self.open_path(p);
                    }
                }
                let has_doc = self.doc.is_some();
                ui.add_enabled_ui(has_doc, |ui| {
                    if ui.button("Export WAV…").clicked() { self.export_wav(); }
                });
                ui.separator();
                ui.label("Local-first • Rust");
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.label(&self.status);
                });
            });
        });

        egui::TopBottomPanel::top("toolbar").show(ctx, |ui| {
            ui.horizontal_wrapped(|ui| {
                let has_doc = self.doc.is_some();
                let can_undo = self.doc.as_ref().is_some_and(|d| d.can_undo());
                let can_redo = self.doc.as_ref().is_some_and(|d| d.can_redo());
                ui.add_enabled_ui(can_undo, |ui| { if ui.button("Undo").clicked() { self.undo(); } });
                ui.add_enabled_ui(can_redo, |ui| { if ui.button("Redo").clicked() { self.redo(); } });
                ui.separator();
                ui.add_enabled_ui(has_doc, |ui| {
                    if ui.button("Trim to selection").clicked() { self.trim(); }
                    if ui.button("Cut selection").clicked() { self.cut(); }
                });
                ui.separator();
                if self.playing.is_some() {
                    if ui.button("Stop").clicked() { self.stop(); }
                } else if ui.add_enabled(has_doc, egui::Button::new("Play")).clicked() {
                    self.play();
                }
                ui.separator();
                if ui.button("Zoom −").clicked() { self.view.samples_per_pixel *= 1.4; }
                if ui.button("Zoom +").clicked() { self.view.samples_per_pixel *= 0.7; }
                if ui.button("Fit").clicked() { self.needs_fit = true; }
                ui.separator();
                ui.checkbox(&mut self.show_ms, "ms readout");
            });
        });

        egui::SidePanel::right("inspector")
            .default_width(270.0)
            .min_width(220.0)
            .show(ctx, |ui| {
                ui.heading("Inspector");
                ui.separator();
                ui.strong("File");
                if let Some(doc) = &self.doc {
                    let buf = doc.current();
                    ui.label(&buf.name);
                    ui.label(format!(
                        "{} ch • {} Hz • {:.3} s",
                        buf.channel_count(),
                        buf.sample_rate,
                        buf.duration_secs()
                    ));
                    if let Some(a) = self.analysis {
                        ui.label(format!(
                            "Peak {:.1} dBFS • RMS {:.1} dBFS",
                            a.peak_db, a.rms_db
                        ));
                        ui.label(format!(
                            "Clipped {} • Silence {:.1}%",
                            a.clipped_samples, a.silence_percent
                        ));
                    }
                } else {
                    ui.label("No file loaded");
                }
                ui.separator();
                ui.strong("Selection");
                if let Some(doc) = &self.doc {
                    let buf = doc.current();
                    let (s, e) = self.selection.unwrap_or((0, buf.frames()));
                    ui.label(format!("Start: {}", self.fmt_pos(s, buf.sample_rate)));
                    ui.label(format!("End:   {}", self.fmt_pos(e, buf.sample_rate)));
                    ui.label(format!("Length: {}", self.fmt_pos(e - s, buf.sample_rate)));
                    if ui.button("Select all").clicked() {
                        self.selection = Some((0, buf.frames()));
                    }
                    if ui.button("Clear selection").clicked() {
                        self.selection = None;
                    }
                }
                ui.separator();
                ui.strong("Fades (ms)");
                ui.horizontal(|ui| {
                    ui.add(egui::DragValue::new(&mut self.fade_in_ms).speed(1.0).range(0.0..=600_000.0).prefix("in "));
                    ui.add(egui::DragValue::new(&mut self.fade_out_ms).speed(1.0).range(0.0..=600_000.0).prefix("out "));
                });
                ui.separator();
                ui.strong("Export");
                ui.label("WAV 16-bit PCM");
                if ui.add_enabled(self.doc.is_some(), egui::Button::new("Export WAV…")).clicked() {
                    self.export_wav();
                }
            });

        egui::CentralPanel::default().show(ctx, |ui| {
            if self.doc.is_none() {
                ui.centered_and_justified(|ui| {
                    ui.label(
                        egui::RichText::new("Drop an audio file here, or click Open")
                            .size(18.0)
                            .color(egui::Color32::from_rgb(140, 155, 170)),
                    );
                });
                return;
            }
            let space = ui.available_size();
            let height = (space.y - 4.0).max(240.0);
            let resp = ui.allocate_rect(
                egui::Rect::from_min_size(ui.cursor().min, egui::vec2(space.x, height)),
                Sense::click_and_drag(),
            );
            let rect = resp.rect;
            let width = rect.width();
            if self.needs_fit {
                self.fit_view(width);
            }
            let frames = self.doc.as_ref().unwrap().current().frames();
            self.clamp_view(width, frames);

            let view = self.view;
            let sample_at_ptr = |x: f32| view.sample_at_x(x, rect);
            let hover_x = ui
                .input(|i| i.pointer.hover_pos())
                .filter(|p| rect.contains(*p))
                .map(|p| p.x);

            if let (Some(doc), Some(pyramid)) = (&self.doc, &self.pyramid) {
                paint(
                    ui.painter(),
                    rect,
                    doc.current(),
                    pyramid,
                    self.view,
                    self.selection,
                    playhead,
                    self.fade_in_ms,
                    self.fade_out_ms,
                    hover_x,
                );
            }

            // Wheel zoom at cursor
            let mut zoom_events = Vec::new();
            ui.input(|i| {
                for ev in &i.events {
                    if let egui::Event::MouseWheel { delta, .. } = ev {
                        if let Some(hover) = i.pointer.hover_pos().filter(|p| rect.contains(*p)) {
                            zoom_events.push((delta.y, hover.x));
                        }
                    }
                }
            });
            for (dy, x) in zoom_events {
                self.zoom_at((-dy as f64 * 0.002).exp(), x, rect, width);
            }

            if resp.drag_started() {
                if let Some(pos) = resp.interact_pointer_pos() {
                    let sample = sample_at_ptr(pos.x.max(rect.left()));
                    let pan = resp.secondary_clicked()
                        || ui.input(|i| i.modifiers.shift)
                        || ui.input(|i| i.pointer.button_down(PointerButton::Middle));
                    if pan {
                        self.drag = Some(DragKind::Pan { last_x: pos.x });
                    } else if let Some((s, e)) = self.selection {
                        let sx = self.view.x_at_sample(s, rect);
                        let ex = self.view.x_at_sample(e, rect);
                        if (pos.x - sx).abs() <= 6.0 {
                            self.drag = Some(DragKind::ResizeStart);
                        } else if (pos.x - ex).abs() <= 6.0 {
                            self.drag = Some(DragKind::ResizeEnd);
                        } else {
                            self.drag = Some(DragKind::Select { anchor: sample });
                            self.selection = Some((sample, sample));
                        }
                    } else {
                        self.drag = Some(DragKind::Select { anchor: sample });
                        self.selection = Some((sample, sample));
                    }
                }
            }
            if resp.dragged() {
                if let Some(pos) = resp.interact_pointer_pos() {
                    match self.drag {
                        Some(DragKind::Select { anchor }) => {
                            let s = sample_at_ptr(pos.x.max(rect.left())).min(frames);
                            self.selection = Some((anchor.min(s), anchor.max(s)));
                        }
                        Some(DragKind::ResizeStart) => {
                            let s = sample_at_ptr(pos.x.max(rect.left())).min(frames);
                            let (_, e) = self.selection.unwrap_or((0, frames));
                            self.selection = Some((s.min(e), e));
                        }
                        Some(DragKind::ResizeEnd) => {
                            let e = sample_at_ptr(pos.x.max(rect.left())).min(frames);
                            let (s, _) = self.selection.unwrap_or((0, frames));
                            self.selection = Some((s, e.max(s)));
                        }
                        Some(DragKind::Pan { last_x }) => {
                            let dx_samples = (last_x - pos.x) as f64 * self.view.samples_per_pixel;
                            let max_start =
                                (frames as f64 - self.view.samples_per_pixel * width as f64).max(0.0) as usize;
                            self.view.start = (self.view.start as f64 + dx_samples)
                                .clamp(0.0, max_start as f64) as usize;
                            self.drag = Some(DragKind::Pan { last_x: pos.x });
                        }
                        None => {}
                    }
                }
            }
            if resp.drag_stopped() {
                self.drag = None;
            }
            if resp.double_clicked() {
                self.needs_fit = true;
            }

            if let Some((s, e)) = self.selection {
                ui.painter().text(
                    egui::pos2(rect.left() + 8.0, rect.bottom() - 6.0),
                    Align2::LEFT_BOTTOM,
                    format!("Selection: {} → {}", self.fmt_pos(s, self.rate()), self.fmt_pos(e, self.rate())),
                    egui::FontId::monospace(11.0),
                    egui::Color32::from_rgb(245, 178, 66),
                );
            }
        });

        egui::TopBottomPanel::bottom("statusbar").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(&self.status);
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.label(format!("{:.3} samples/px", self.view.samples_per_pixel));
                });
            });
        });
    }
}

impl SlimTrimApp {
    fn rate(&self) -> u32 {
        self.doc.as_ref().map_or(48_000, |d| d.current().sample_rate)
    }

    fn fmt_pos(&self, samples: usize, rate: u32) -> String {
        if self.show_ms {
            format!("{:.3} ms", samples as f64 * 1000.0 / rate.max(1) as f64)
        } else {
            format!("{} smp", samples)
        }
    }
}
