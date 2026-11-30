---
"@physiomelinks/bg2cellml": minor
---

`RT` is the gas constant `R` times the temperature `T`, and a model sets `T`.

- bg2cellml: a domain constant can be defined by an equation in the domain's other constants (`bgf:definedBy`) and can be fixed (`bgf:isFixed`), as physiomelinks/BG-RDF's chemical and hydraulic domains now declare `R` (8.314462618 J/(mol K), fixed), `T` (310.15 K) and `RT = R*T`. The CellML has `R` and `T` with their values and `RT` with none, defined by `RT = R*T` after the other equations under the comment `Domain constants` (in sections, under `Other relations`). A model's `bgf:constantValue` for a fixed constant or a defined one is an error: for `RT` it says to give `T` instead.

At the default temperature `RT` is 2578.73058 J/mol, as before.
