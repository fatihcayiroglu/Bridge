//! Bridge composer text field for GPUI (feasibility spike 1).
pub mod mask;
pub mod model;
pub mod turkish;
pub mod view;

pub use mask::MASK_CHAR;
pub use model::{EditKind, Motion, TextModel};
pub use turkish::CaseLocale;
pub use view::{KEY_CONTEXT, FieldColors, FieldLayout, TextField, TextFieldEvent, bind_keys};
