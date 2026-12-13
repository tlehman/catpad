---
name: draw
label: Draw
key: d
hint: Draw or redraw diagrams for what the Lean says now
when: draw a diagram, picture or commutative square
examples: draw the square for this lemma | sketch the diagram | make a picture of the functor
---
Draw or redraw diagrams for what the Lean in the buffer says now. Use the `diagram` command: objects for the types, arrows for the functions, maps and morphisms that are actually defined, and a `comm` cell for each proved equation that says a square or a triangle commutes. Bind every item to a real Lean term, never a placeholder. Lay the objects out so arrows cross as little as possible, and put each diagram next to the declarations it pictures. Keep diagrams that are still right, fix the ones that are wrong or stale, and do not change the mathematics. Check until Lean accepts the buffer and every diagram renders.

What the user typed with this request. It narrows the request, and where it differs from what is above, it wins:

<typed>
{{input}}
</typed>
