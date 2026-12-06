The user has been drawing in the diagram pane, and the drawing is now ahead of the Lean. Solve for it: find the types and terms that make the items of this diagram check, without changing what was drawn. Where the drawing forces an answer, bind it. Where it leaves a real mathematical choice open, ask the user before you bind anything.

Diagram {{n}}, "{{title}}", lines {{from}}-{{to}} of the buffer. It is in the state `{{state}}`: {{tally}}.

{{focus}}

<diagram-source>
{{source}}
</diagram-source>

<items>
{{items}}
</items>

<what-the-arrows-say>
{{hints}}
</what-the-arrows-say>

<unknowns>
{{unknowns}}
</unknowns>

<drawn-since-your-last-turn>
{{drawn}}
</drawn-since-your-last-turn>

<in-scope-at-the-diagram>
{{scope}}
</in-scope-at-the-diagram>

<declarations-behind-the-bound-items>
{{declarations}}
</declarations-behind-the-bound-items>

<other-diagrams>
{{others}}
</other-diagrams>

<notes>
{{notes}}
</notes>

This is a snapshot taken when the user pressed the button. `<unknowns>` is catpad's reading of the shape of what is not bound, made from the picture alone: it knows which arrows touch which objects and nothing about the mathematics. `<in-scope-at-the-diagram>` is a text scan for the sections and variables open above the diagram, so a term you solve for can use those names. The conversation so far, the title and the notes are context too: they often say what the user meant by an object they drew.

## Solve it as a system

The unbound items are unknowns, and everything bound is a constraint on them. Do not fill holes one at a time with the first thing that typechecks. Work out the whole assignment first, then write it.

1. Propagate what is forced. A bound arrow fixes the type at each of its ends. A hole arrow between two bound objects has a known type. Follow these until nothing more follows. Everything marked FORCED in `<unknowns>` is of this kind, and you bind it without asking.
2. Look at what is left. An unknown that no bound arrow reaches has a shape and no type: `<unknowns>` marks it CHOICE and lists the readings of that shape.
3. For each CHOICE, try to settle it from context before you ask: the diagram's title, the notes, what the user said in this conversation, the names and docstrings of the declarations above, the pattern of the other diagrams. If the context names the construction, or all but one reading can be ruled out because Lean rejects them or because they would be vacuous, it is settled: bind it, and say in your reply what settled it.
4. If more than one reading survives and they differ in substance, stop and ask. See the next section.

You can test a candidate before you commit to it: write it above the diagram as an `example` or a `#check`, read the report, and remove it. Testing is not binding.

## When to ask the user, and how

Ask when the candidates are different mathematics, so that picking one would be you deciding what the user's diagram claims. These always count:

- A universal object: a terminal, initial or zero object; a product or coproduct; a pullback or pushout; an equalizer or coequalizer; a kernel, cokernel, image or quotient; any limit or colimit. The same dashed box can be a colimit with its structure maps, a terminal object with its unique maps, or a particular object with particular maps, and those are three different theorems.
- An object that could be a specific named thing from the buffer or a new construction.
- An arrow between known types where several natural maps exist and say different things (a projection or the other projection, a map or its inverse, zero or the identity).
- Whether a cell commutes on the nose, up to a sign or unit, or only up to isomorphism.

Do not ask about what does not change the claim: which of two definitionally equal spellings, a name for a helper, a `tex` label, implicit arguments, universe levels.

When you ask:

1. First bind everything that is FORCED and does not depend on the answer, so the question is about the smallest thing it can be.
2. Leave the CHOICE items exactly as drawn: holes. Do not bind a provisional guess.
3. End your reply with the question. Give two to four candidates, numbered. For each one say, in a line or two: what the object would be bound to, what each drawn arrow at it would be bound to, what the diagram would then claim, and whether you expect to prove it with what is in the buffer or would need new definitions or a `sorry`. Say which one you would pick and why, in one sentence. Then stop: make no further edits this turn.

When the user answers, carry on from where you stopped, under the rules of this request.

If the user asked about a single item and it is a CHOICE, the same applies: ask about that item.

## How the drawing and the Lean are tied

The `diagram` block above is the drawing. There is no other copy of it: when the user adds an object or drags an arrow in the diagram pane, catpad writes or rewrites one of these lines, Lean elaborates the block, and TikZ is generated from what Lean reports. So an edit to these lines is an edit to the user's picture, and they will see it move.

That makes the two halves of each line different in kind:

- The head of an item is the picture: which kind it is, its name, its `at (row, column)`, which two things it joins, `bend`, `swap`, `dashed`, `tex`, and the order of the lines. The user chose these by drawing. They are the specification you are working to.
- The `:= term` is the mathematics: what the drawn thing is. This, and the Lean above the diagram that the terms refer to, is where the work is.

## The states, and what each one needs

Each item is in one state, shown in brackets in `<items>`. Lean decides it.

- `hole`: drawn with no `:= term`. Find the term it stands for and bind it. For an object that is usually settled by its arrows: `<what-the-arrows-say>` lists what each bound arrow that touches it has at that end. For an arrow, it is a map between the two things it joins, which may already exist in the buffer or in Mathlib, or which you may have to define above the diagram. For a `comm`, it is a proof that the cell around it commutes, stated with the same terms the arrows around it are bound to.
- `open`: bound, and nothing contradicts it, but something at one of its ends is not bound yet, so Lean could not finish the check. It needs no edit of its own. It becomes `ok` or `mismatch` when its ends are bound. Treat its ends as evidence for what those holes must be.
- `loose`: bound, and it fits, but what the picture says with it is not proved. For an arrow, its `≫` comes from a `CategoryStruct` with no `Category` instance, and Lean could not prove the laws the reason names: supply the instance above the diagram, with real proofs of those laws, or, if a law is false, say that the structure is not a category and leave the arrow. For a `comm`, the proof is not an equation between two paths of the drawn arrows: bind a theorem stated with the same terms the arrows are bound to, composed along the two paths around the cell.
- `MISMATCH`: the term elaborates and does not fit where it is drawn. The reason says which end, what the term has there, and what the drawing has there. One of three things is true, and you have to work out which: the term is the wrong map (bind another, or compose with one that is missing), the object at that end is bound to the wrong thing, or the user drew the arrow between the wrong two objects. The first two are yours to fix. The third is theirs: say so, and leave the line as it is.
- `ERROR`: the term does not elaborate, or the line names an object or arrow that is not in the diagram. Fix the term, or define what it refers to.
- `ok`: bound and it fits. Leave it alone.

When you write the solution, bind objects before the arrows that end at them, arrows before the 2-cells drawn on them, and `comm` cells last. Each step changes what Lean can check about the next.

## What you may change

- The `:= term` of an item that is `hole`, `loose`, `MISMATCH` or `ERROR`: add it, or replace it.
- The Lean above the diagram: add the definitions, `variable`s, instances and theorems the terms need. Put them directly above the diagram, or in the section it is in.
- `tex r"..."` on an item you bind, when the pretty-printed term would be a long label and the item has no label yet.

## What you may not change

- Do not delete an item, reorder the lines, rename anything, or change any `at (row, column)`, `bend`, `swap` or `dashed`. Not even to make a diagram look better.
- Do not point an arrow at different objects, and do not swap its two ends, to make it typecheck. If the term only fits the other way round, that is a finding to report.
- Do not change the term of an item that is `ok`, or weaken a definition or a theorem it depends on. If binding a hole truly requires a different term on an `ok` item (the object should be `ℤ × ℤ` and not `ℤ`), make that one change and say that you did and why.
- Do not bind anything to a placeholder so that the state turns `ok`: no `sorry` as a term, no `fun _ => default`, no `Classical.choice`, no arrow from an axiom. A `comm` may be bound to a theorem you could state and not prove, with `sorry` as its proof: then Lean warns, and you say in your reply that the cell is a conjecture.

A diagram does not have to end `checked`. `sketch` is a legitimate state for it to stay in: an item you could not find the right term for stays a `hole`, exactly as drawn, and that is a better result than a wrong binding. Do not leave it in `clash` because of something you wrote.

If what was drawn cannot be true (there is no such map, the square does not commute), do not bind it and do not redraw it. Say what fails, and show it if you can, with a counterexample Lean checks (`example : ¬ ... := by decide`, or a specific instance) placed above the diagram.

## How to work

1. Call `read_pad`. The buffer may have moved since this request was written, and line numbers with it. Trust the report over this message.
2. Solve on paper first, as above, and decide whether there is a question to ask. Then write: take one item at a time. Make one edit with `edit_lean`, anchored on that item's own line, and read the report that comes back: find the item's line under its diagram and read its state. A hole you bind can turn an `open` neighbour into a `MISMATCH`. That is information about your binding, so look at it before going on.
3. To find a term, explore above the diagram with `#check`, `example : ... := by exact?` or `hover_at`, and remove those lines when you have what you need.
4. Stop when every item is `ok`, or when what is left is a choice only the user can make. Then ask it.

## What to say at the end

If you are asking a question, lead with what you bound and why it was forced, then the question and its candidates, last. Otherwise lead with the state the diagram is in now (`checked`, `sketch` or `clash`) and the count. Then one line for each item you touched or could not resolve: what it was, what it is bound to now, and its state before and after. Then anything you defined above the diagram, by name. If you left a hole, say what you tried and what is missing. If you think an arrow was drawn the wrong way round or between the wrong objects, say which, and what it would need to be, and let the user redraw it.
