//! Op-based, memory-flat undo/redo: keep the source once and replay edit ops.

use crate::audio::AudioBuffer;
use crate::edit::{apply_cut, apply_trim};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EditOp {
    Trim { start: usize, end: usize },
    Cut { start: usize, end: usize },
}

impl EditOp {
    pub fn apply(&self, buf: &mut AudioBuffer) {
        match *self {
            EditOp::Trim { start, end } => apply_trim(buf, start, end),
            EditOp::Cut { start, end } => apply_cut(buf, start, end),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Document {
    original: AudioBuffer,
    ops: Vec<EditOp>,
    redo_stack: Vec<EditOp>,
    cached: AudioBuffer,
}

impl Document {
    pub fn new(buffer: AudioBuffer) -> Self {
        Self {
            cached: buffer.clone(),
            original: buffer,
            ops: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn current(&self) -> &AudioBuffer {
        &self.cached
    }

    pub fn can_undo(&self) -> bool {
        !self.ops.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    fn push(&mut self, op: EditOp) {
        self.ops.push(op);
        self.redo_stack.clear();
        self.replay();
    }

    fn replay(&mut self) {
        let mut buf = self.original.clone();
        for op in &self.ops {
            op.apply(&mut buf);
        }
        self.cached = buf;
    }

    pub fn trim_to(&mut self, start: usize, end: usize) {
        let frames = self.cached.frames();
        let start = start.min(frames);
        let end = end.clamp(start, frames);
        self.push(EditOp::Trim { start, end });
    }

    pub fn cut(&mut self, start: usize, end: usize) {
        let frames = self.cached.frames();
        let start = start.min(frames);
        let end = end.clamp(start, frames);
        self.push(EditOp::Cut { start, end });
    }

    pub fn undo(&mut self) -> bool {
        if let Some(op) = self.ops.pop() {
            self.redo_stack.push(op);
            self.replay();
            true
        } else {
            false
        }
    }

    pub fn redo(&mut self) -> bool {
        if let Some(op) = self.redo_stack.pop() {
            self.ops.push(op);
            self.replay();
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc() -> Document {
        Document::new(AudioBuffer::new(
            vec![vec![0.1, 0.2, 0.3, 0.4, 0.5]],
            48000,
            "x",
        ))
    }

    #[test]
    fn trim_cut_undo_redo_replay() {
        let mut d = doc();
        d.trim_to(1, 5);
        assert_eq!(d.current().channels[0], vec![0.2, 0.3, 0.4, 0.5]);
        d.cut(1, 2);
        assert_eq!(d.current().channels[0], vec![0.2, 0.4, 0.5]);
        assert!(d.undo());
        assert_eq!(d.current().channels[0], vec![0.2, 0.3, 0.4, 0.5]);
        assert!(d.redo());
        assert_eq!(d.current().channels[0], vec![0.2, 0.4, 0.5]);
        assert!(d.undo());
        assert!(d.undo());
        assert_eq!(d.current().channels[0], vec![0.1, 0.2, 0.3, 0.4, 0.5]);
        assert!(!d.undo());
    }
}
