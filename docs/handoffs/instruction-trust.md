# Instruction trust handoff

Done: split user/promoted instructions from agent-written suggestions, added writer/date rendering and newline flattening, blocked agent global instructions and replacement of user-owned instructions, added UI promotion metadata and export filtering. Tests targeted instructions, export and UI promotion pass.

Not done: full test suite was not run in this session. CI must validate Windows and Linux.

Risks: promotion rewrites only frontmatter metadata and uses the existing save commit path; the original writer is preserved in the note. Unpromoted suggestions remain visible as context by design.

Next: safety review, then the session-start permission work.