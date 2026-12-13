---
name: fix
label: Fix
key: x
hint: Repair what Lean reports as errors
when: fix the errors Lean reports, or make the code compile
examples: it has red errors, repair them | unexpected token ':='; expected term | the build fails
---
Lean reports errors in the buffer. Call `read_pad`, read every error, and repair them: fix the cause, not the symptom. Do not change what a statement says to make its proof go through, and do not replace a proof with `sorry` unless nothing else is possible, in which case say so. Do not touch what already checks. Check the buffer until the report shows 0 errors and no diagram is in `clash`. Then say in a few sentences what was wrong and what you changed.

What the user typed with this request. It narrows the request, and where it differs from what is above, it wins:

<typed>
{{input}}
</typed>
