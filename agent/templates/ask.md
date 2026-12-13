---
name: ask
label: Ask
key: a
hint: Answer a question about the mathematics or the code
when: ask a question or request an explanation about the mathematics or the code
examples: why does the unit satisfy the triangle identity? | what does this tactic do? | how do I read this notation?
---
The user asks:

<typed>
{{input}}
</typed>

Answer it about the mathematics or about the Lean in the pad. Read the pad if the answer depends on it, and use `hover_at` or `goal_at` if you need what Lean knows. Answer in plain words, with the mathematics in LaTeX between dollars. Do not edit the buffer unless the question asks you to; if an edit would help, offer it and say what it would be.
