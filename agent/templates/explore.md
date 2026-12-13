---
name: explore
label: Explore
key: e
hint: Look for the categorical structure behind the notes
when: understand an expression categorically: its universal property, adjunction or naturality
examples: what is the universal property here? | A × (B + C) ≅ (A × B) + (A × C) | is this a pullback in disguise?
---
Look for categorical structure in the notes. Treat the expression as the shadow of something more structured, and try readings: a universal property (a limit, a colimit, an adjunction, a representable functor), a naturality square, a factorisation through an intermediate object, a functor applied to a simpler identity, a symmetry or group action, an instance of a known relation. For each reading that fits, say in one or two sentences what the objects and arrows are and how well it fits. Be blunt about readings that only fit superficially. Then take the most promising one, define its objects and arrows in Lean in the buffer, and draw it with the `diagram` command, so that every object and arrow is a Lean term that typechecks and every `comm` cell is a proof. A small diagram that explains why the identity holds beats a big one that restates it. Check until Lean accepts the buffer and the diagram renders.

What the user typed with this request. It narrows the request, and where it differs from what is above, it wins:

<typed>
{{input}}
</typed>
