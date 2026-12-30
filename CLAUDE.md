# Claude Instructions For This Project

## Design Proposals And Mockups Go In Claude Design

When the user asks to propose a design, show a mockup, or preview a UI idea that is not built yet, build it in **Claude Design**: an Artifact made from the Design type (`create_from_type` with the Design type's slug). Give the user the canvas link.

- Do this first, before any other preview. Do not reply with a local HTML file, a text description, or an ASCII sketch instead.
- This overrides the "Real Product UI Previews" section of `AGENTS.md` for proposals. The `output/*.html` convention there is only for verifying UI that is already built, or as an extra alongside the Claude Design canvas when the user asks for one.
- Match the product's real look in the canvas: colors and fonts from `tokens.css`, wording and states from the real components.

## See Frontend Work Yourself Before Reporting

When a frontend or UI task is done, always look at it yourself first, before reporting to the user.

1. Open the real screen and take screenshots of every screen, state, width and theme the change touches. This includes design mockups. Measurements, passing tests and reading the code do not count as looking.
2. Judge what you see: alignment, spacing, text size, cut-off or wrapped text, overlaps, colors, and whether it matches the rest of the app.
3. If it has a flaw or could clearly look better, fix or enhance it, then look again. Repeat until it is right.
4. Only then report to the user. Say what you looked at, and name anything you could not see.
