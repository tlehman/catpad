---
name: formalize
label: Formalize
key: f
hint: State what is written in Lean and prove it
when: write a mathematical statement or theorem in Lean, or ask for it to be formalized
examples: state this theorem in Lean | the limit of a sum is the sum of the limits | formalise: every subgroup of a cyclic group is cyclic
---
Formalize what is in the notes. State it in Lean 4 with Mathlib, in the buffer, and state it faithfully: the same quantifiers, the same domains, nothing stronger and nothing weaker than what is written. Where the notes are ambiguous (does a variable range over ℕ or ℤ? is F a sequence Mathlib already has?) choose the reading the notes most likely mean, and say which you chose. Use Mathlib's definitions where they exist. Define anything else as a `def` with a docstring. Keep what is already in the buffer unless it conflicts. Prove the statement if you can. If you cannot, leave `sorry` in the proof and say what is missing. Check the buffer until Lean accepts it. Then tell me in two or three sentences what the Lean statement says.

What the user typed with this request. It narrows the request, and where it differs from what is above, it wins:

<typed>
{{input}}
</typed>
