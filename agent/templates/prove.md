---
name: prove
label: Prove
key: p
hint: Fill a sorry or finish a proof
when: prove a theorem, replace a sorry or finish a proof
examples: prove the lemma | remove the sorry | complete the argument
---
Finish the proofs in the buffer. Call `read_pad`, find the `sorry`s and the proofs that stop short, and prove them: replace each `sorry` with a proof that Lean accepts, one at a time, reading the report after every edit. Do not change a statement to make it easier, and do not add axioms. If a statement is false or cannot be proved with what is here, stop and say why, with a counterexample if Lean can check one, and leave that `sorry` in place. Then say in a few sentences what you proved and how.

What the user typed with this request. It narrows the request, and where it differs from what is above, it wins:

<typed>
{{input}}
</typed>
