/-! # A Fibonacci identity is a Plücker relation

For all integers $a$, $b$, $c$:

  $$(-1)^c F(a) F(b-c) + (-1)^b F(c) F(a-b) + (-1)^a F(b) F(c-a) = 0$$

Click anything in the diagrams on the right. Edit anything here. -/

/-- The plane the Fibonacci numbers live in. -/
abbrev V := ℤ × ℤ

/-- The bracket: the 2×2 determinant of two vectors. -/
def br (u w : V) : ℤ := u.1 * w.2 - u.2 * w.1

/-- One step of the recurrence, $(x, y) \mapsto (y, x + y)$. It can be undone, so it
runs backwards as well as forwards. -/
def T : V ≃ V where
  toFun u := (u.2, u.1 + u.2)
  invFun u := (u.2 - u.1, u.1)
  left_inv u := by ext <;> simp
  right_inv u := by ext <;> simp

/-- The orbit: $v_n = (F_n, F_{n+1})$, for every integer $n$. -/
def v (n : ℤ) : V := (T ^ n) (0, 1)

/-- The Fibonacci numbers, negative indices included. -/
def F (n : ℤ) : ℤ := (v n).1

#eval (List.range 13).map fun i => F (i - 6)

/-! ## Where the signs come from -/

/-- Multiplying by a sign. -/
def scale (s : ℤˣ) (x : ℤ) : ℤ := s * x

/-- The bracket, as a map out of pairs. -/
def det : V × V → ℤ := fun p => br p.1 p.2

/-- One step flips the bracket. This is $\det T = -1$. -/
theorem br_step (u w : V) : br (T u) (T w) = -br u w := by
  simp [br, T]; ring

/-- So does one step back. -/
theorem br_back (u w : V) : br (T⁻¹ u) (T⁻¹ w) = -br u w := by
  have h := br_step (T⁻¹ u) (T⁻¹ w)
  simp at h
  change br (T.symm u) (T.symm w) = -br u w
  linarith

/-- $n$ steps multiply the bracket by $(-1)^n$. -/
theorem br_pow (n : ℤ) (u w : V) : br ((T ^ n) u) ((T ^ n) w) = n.negOnePow * br u w := by
  induction n using Int.induction_on generalizing u w with
  | zero => simp
  | succ k ih =>
    rw [zpow_add_one, Equiv.Perm.mul_apply, Equiv.Perm.mul_apply, ih, br_step, Int.negOnePow_succ]
    simp
  | pred k ih =>
    rw [zpow_sub_one, Equiv.Perm.mul_apply, Equiv.Perm.mul_apply, ih, br_back, Int.negOnePow_sub]
    simp

section
variable (n : ℤ)

/-- The square commutes: the bracket is natural, up to the sign $(-1)^n$. -/
theorem sign_square : det ∘ Prod.map (T ^ n) (T ^ n) = scale n.negOnePow ∘ det := by
  funext p; exact br_pow n p.1 p.2

diagram "The sign: n steps scale the bracket by (-1)^n"
  obj A at (0, 0) := V × V
  obj B at (0, 1) := V × V
  obj C at (1, 0) := ℤ
  obj D at (1, 1) := ℤ
  hom A B tex r"T^n \times T^n" := Prod.map (T ^ n) (T ^ n)
  hom A C swap := det
  hom B D := det
  hom C D swap tex r"(-1)^n \cdot" := scale n.negOnePow
  comm at (0.5, 0.5) := sign_square n

end

/-! ## The identity -/

theorem v_add (n k : ℤ) : (T ^ n) (v k) = v (n + k) := by
  simp [v, zpow_add, Equiv.Perm.mul_apply]

/-- The bracket against v 0 reads off a Fibonacci number. -/
theorem br_v_zero (k : ℤ) : br (v k) (v 0) = F k := by
  simp [br, F, v]

/-- d'Ocagne: every bracket of two orbit points is a signed Fibonacci number. -/
theorem docagne (m n : ℤ) : br (v m) (v n) = n.negOnePow * F (m - n) := by
  have h := br_pow n (v (m - n)) (v 0)
  rw [v_add, v_add, br_v_zero] at h
  simpa using h

/-- The three-term Plücker expression of four vectors in the plane. -/
def pl : V × V × V × V → ℤ :=
  fun (u, w, x, y) => br u y * br w x + br x y * br u w + br w y * br x u

/-- The constant map 0. -/
def zero : V × V × V × V → ℤ := fun _ => 0

/-- Plücker: it vanishes on any four vectors. No induction, no Fibonacci. -/
theorem plucker : pl = zero := by
  funext ⟨u, w, x, y⟩; simp [pl, zero, br]; ring

/-- Three indices pick four points of the orbit: v a, v b, v c, and v 0. -/
def orbit : ℤ × ℤ × ℤ → V × V × V × V :=
  fun (a, b, c) => (v a, v b, v c, v 0)

/-- The left side of the identity. -/
def lhs : ℤ × ℤ × ℤ → ℤ :=
  fun (a, b, c) =>
    c.negOnePow * (F a * F (b - c)) + b.negOnePow * (F c * F (a - b)) + a.negOnePow * (F b * F (c - a))

/-- The left side is the Plücker expression of four orbit points. -/
theorem lhs_factors : pl ∘ orbit = lhs := by
  funext ⟨a, b, c⟩
  simp only [Function.comp, pl, orbit, lhs, br_v_zero]
  simp only [docagne]
  ring

diagram "The identity: it factors through a map that is zero"
  obj I at (0, 0) := ℤ × ℤ × ℤ
  obj W at (0, 1.4) := V × V × V × V
  obj Z at (1, 1.4) := ℤ
  hom I W := orbit
  hom I Z swap := lhs
  hom W Z bend 30 := pl
  hom W Z bend -30 swap := zero
  comm at (0.35, 0.95) := lhs_factors
  comm at (0.5, 1.4) := plucker

/-- The identity, for all integers a, b, c. -/
theorem fib_identity (a b c : ℤ) :
    c.negOnePow * (F a * F (b - c)) + b.negOnePow * (F c * F (a - b)) + a.negOnePow * (F b * F (c - a)) = 0 := by
  have h := congrFun (lhs_factors.symm.trans (congrArg (· ∘ orbit) plucker)) (a, b, c)
  simpa [lhs, zero] using h

/-! ## Why the Plücker expression is zero

Fix y. In the other three vectors the expression is linear in each and changes
sign when two are swapped: it is a 3-form on the plane. Every 3-form factors
through $\Lambda^3 V$, and for a plane the map into $\Lambda^3 V$ is already zero. -/

/-- The Plücker expression with its last vector fixed, as an alternating 3-form. -/
def plForm (y : V) : V [⋀^Fin 3]→ₗ[ℤ] ℤ where
  toFun m := pl (m 0, m 1, m 2, y)
  map_update_add' := by
    intro inst m i a b
    obtain rfl : inst = instDecidableEqFin 3 := Subsingleton.elim _ _
    fin_cases i <;> simp [pl, br, Function.update] <;> ring
  map_update_smul' := by
    intro inst m i c a
    obtain rfl : inst = instDecidableEqFin 3 := Subsingleton.elim _ _
    fin_cases i <;> simp [pl, br, Function.update] <;> ring
  map_eq_zero_of_eq' := by
    intro m i j h hij
    fin_cases i <;> fin_cases j <;> simp_all [pl, br] <;> ring

/-- The universal 3-form on a plane is zero: of three basis vectors, two are the same. -/
theorem iota_zero : exteriorPower.ιMulti ℤ 3 (M := V) = 0 :=
  Module.Basis.ext_alternating (Module.Basis.finTwoProd ℤ) fun v hv =>
    absurd (Fintype.card_le_of_injective v hv) (by decide)

section
variable (y : V)

/-- Every 3-form factors through $\Lambda^3 V$. That is what $\Lambda^3 V$ is for. -/
theorem plForm_factors :
    (exteriorPower.alternatingMapLinearEquiv (plForm y)).compAlternatingMap (exteriorPower.ιMulti ℤ 3) = plForm y :=
  exteriorPower.alternatingMapLinearEquiv_comp_ιMulti _

diagram "Why it is zero: a plane has no 3-forms"
  obj T at (0, 0) tex r"V^3" := Fin 3 → V
  obj L at (0, 1.3) tex r"\Lambda^3 V" := ⋀[ℤ]^3 V
  obj Z at (1, 1.3) := ℤ
  hom T L bend 25 tex r"\iota" := exteriorPower.ιMulti ℤ 3 (M := V)
  hom T L bend -25 swap tex r"0" := (0 : V [⋀^Fin 3]→ₗ[ℤ] ⋀[ℤ]^3 V)
  hom T Z swap tex r"P_y" := plForm y
  hom L Z tex r"\widetilde{P_y}" := exteriorPower.alternatingMapLinearEquiv (plForm y)
  comm at (0, 0.65) := iota_zero
  comm at (0.42, 0.95) := plForm_factors y

/-- So the form is zero: it factors through a map that is zero. -/
theorem plForm_zero : plForm y = 0 := by
  rw [← plForm_factors y, iota_zero]
  ext m
  simp

end

/-- Plücker again, this time with its reason. -/
theorem plucker_because : pl = zero := by
  funext ⟨u, w, x, y⟩
  show plForm y ![u, w, x] = 0
  rw [plForm_zero]
  rfl
