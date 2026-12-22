---
"@physiomelinks/bg2cellml": patch
---

A bond graph with no storage converts to an algebraic model.

- bg2cellml: the variable of integration `t` is declared only when an equation uses it. A model of fixed potentials and reactions alone has no differential equation, and its unused `t` failed libCellML's analysis ("The type of variable 't' in component 'main' is unknown").
