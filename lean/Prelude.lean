/-
The diagram language. Elaborated once on top of `import Mathlib`; every buffer
the explorer checks is elaborated on top of this.

  diagram "title"
    obj A at (0, 0) := V × V
    obj B at (0, 1) tex r"\mathbb{Z}" := ℤ
    obj X at (1, 0)                       -- drawn, not bound yet
    hom A B := f
    hom F : A X                           -- a named arrow, not bound yet
    hom G : A X bend 30 := g
    cell F G := η                         -- a 2-cell between two named arrows
    comm at (0.5, 0.5) := f_natural

Every item is drawn, and every item is in one of six states:

  ok        bound to a term, and the term fits where it is drawn
  loose     bound, and it fits, but Lean has not enforced what the picture
            says with it: an arrow whose composition is not known to obey the category laws,
            a commuting cell whose proof is not an equation between two
            paths of arrows drawn here (a warning)
  hole      drawn, with no `:= term` yet (a warning)
  open      bound, and nothing contradicts it, but something it attaches to
            is not bound yet, so the fit is not decided
  mismatch  bound to a term that elaborates and does not fit (an error)
  error     the term does not elaborate, or the item names something that
            is not there (an error)

`obj` terms are elaborated and their types recorded. `hom A B := f` also checks
that `f` really goes from the term bound to `A` to the term bound to `B`: as a
function, a bundled map (anything with a `FunLike` instance), a morphism or an
isomorphism in a category, a functor or an equivalence of categories.
`cell F G := η` checks the same one level up, against the terms bound to the
arrows `F` and `G`: a natural transformation, a natural isomorphism, a
2-morphism, or an equation.

An arrow `X ⟶ Y` is `ok` only when its composition obeys the category laws. A
`Category` (or a `Bicategory`) carries them. With a bare `CategoryStruct`, `≫`
is there and nothing says it is associative or unital, so Lean tries to prove
`id_comp`, `comp_id` and `assoc` by itself: if it can, the arrow is `ok`, and
if it cannot, the arrow is `loose` and says which laws are missing.

`comm` binds a proof. It is `ok` when the proof concludes in an equation whose
two sides are composites of arrows drawn in this diagram, along two paths with
the same start and the same end. A proof of anything else is `loose`, and a
proof that the two sides differ is a `mismatch`.

An item that fails does not stop the diagram: its error is logged where it is,
and the rest is elaborated and drawn around it.

The command reports what it found as one JSON message, which the server turns
into TikZ. Source positions are the language server's: lines from 0, columns
in UTF-16 units.
-/
import Mathlib

open Lean Elab Command Term Meta

namespace Diagram

declare_syntax_cat diagCoord
syntax num : diagCoord
syntax scientific : diagCoord
syntax "-" num : diagCoord
syntax "-" scientific : diagCoord

declare_syntax_cat diagOpt (behavior := both)
syntax (name := optTex) &"tex" str : diagOpt
syntax (name := optBend) &"bend" diagCoord : diagOpt
syntax (name := optSwap) &"swap" : diagOpt
syntax (name := optDashed) &"dashed" : diagOpt

declare_syntax_cat diagItem (behavior := both)
syntax (name := itemObj) &"obj" ident " at " "(" diagCoord "," diagCoord ")" diagOpt* (" := " term)? : diagItem
syntax (name := itemHom) &"hom" (atomic(ident " : "))? ident ident diagOpt* (" := " term)? : diagItem
syntax (name := itemCell) &"cell" (atomic(ident " : "))? ident ident diagOpt* (" := " term)? : diagItem
syntax (name := itemComm) &"comm" " at " "(" diagCoord "," diagCoord ")" diagOpt* (" := " term)? : diagItem

syntax (name := diagramCmd) "diagram " str withPosition((colGe diagItem)*) : command

private def coord : TSyntax `diagCoord → Float
  | `(diagCoord| $n:num) => n.getNat.toFloat
  | `(diagCoord| - $n:num) => -n.getNat.toFloat
  | `(diagCoord| $s:scientific) => sci s
  | `(diagCoord| - $s:scientific) => -(sci s)
  | _ => 0
where sci (s : TSyntax scientificLitKind) : Float :=
  let (m, sign, e) := s.getScientific
  Float.ofScientific m sign e

structure Opts where
  tex : Option String := none
  bend : Float := 0
  swap : Bool := false
  dashed : Bool := false

private def opts (os : Array (TSyntax `diagOpt)) : Opts := Id.run do
  let mut o : Opts := {}
  for s in os do
    let k := s.raw.getKind
    if k == ``optTex then o := { o with tex := s.raw[1].isStrLit? }
    else if k == ``optBend then o := { o with bend := coord ⟨s.raw[1]⟩ }
    else if k == ``optSwap then o := { o with swap := true }
    else if k == ``optDashed then o := { o with dashed := true }
  return o

/-- Positions are the language server's: lines from 0, columns in UTF-16 units. -/
private def spanJson (first last : Syntax) : TermElabM Json := do
  let map ← getFileMap
  match first.getPos?, last.getTailPos? with
  | some a, some b =>
    let p := map.utf8PosToLspPos a
    let q := map.utf8PosToLspPos b
    return json% { line: $(p.line), ch: $(p.character), endLine: $(q.line), endCh: $(q.character) }
  | _, _ => return Json.null

private def rangeJson (stx : Syntax) : TermElabM Json := spanJson stx stx

/-- If the term is headed by a constant declared in this buffer, where that is. -/
private def declJson (e : Expr) : MetaM (Json × Json × Json) := do
  let some c := e.getAppFn.constName? | return (Json.null, Json.null, Json.null)
  let doc := match ← findDocString? (← getEnv) c with
    | some d => Json.str d.trimAscii.toString
    | none => Json.null
  -- Only declarations of this buffer: a range in an imported file means nothing here.
  if (← getEnv).getModuleIdxFor? c |>.isSome then return (toJson c, Json.null, doc)
  let some r ← findDeclarationRanges? c | return (toJson c, Json.null, doc)
  let r := r.range
  return (toJson c,
    json% { line: $(r.pos.line - 1), ch: $(r.charUtf16), endLine: $(r.endPos.line - 1), endCh: $(r.endCharUtf16) },
    doc)

private def pp (e : Expr) : MetaM String := return (← ppExpr e).pretty 100

/-- The source and target of `f`, read off its type. For a 2-cell they are arrows. -/
private def endpoints (f : Expr) (cell : Bool) : MetaM (Option (Expr × Expr × String)) := do
  let t ← whnfR (← instantiateMVars (← inferType f))
  let functors (x : Expr) : MetaM Bool := return (← whnfR (← inferType x)).isAppOf ``CategoryTheory.Functor
  if t.isAppOfArity ``Quiver.Hom 4 then
    let x := t.getArg! 2
    return some (x, t.getArg! 3, if ← functors x then "natural transformation" else if cell then "2-morphism" else "morphism")
  if t.isAppOfArity ``CategoryTheory.Iso 4 then
    let x := t.getArg! 2
    return some (x, t.getArg! 3, if ← functors x then "natural isomorphism" else "isomorphism")
  if cell then
    if t.isAppOfArity ``Eq 3 then return some (t.getArg! 1, t.getArg! 2, "equation")
    return none
  if let .forallE _ d b _ := t then
    if !b.hasLooseBVars then return some (d, b, "function")
  if t.isAppOfArity ``CategoryTheory.Functor 4 then
    return some (t.getArg! 0, t.getArg! 2, "functor")
  if t.isAppOfArity ``CategoryTheory.Equivalence 4 then
    return some (t.getArg! 0, t.getArg! 1, "equivalence")
  try
    let α ← mkFreshTypeMVar
    let β ← mkFreshTypeMVar
    let cls ← mkAppM ``FunLike #[t, α, β]
    let some _ ← synthInstance? cls | return none
    return some (← instantiateMVars α, ← instantiateMVars β, "bundled map")
  catch _ => return none

/-- Elaborates the term an item is bound to, on its own. An error in it is
logged where it is and comes back as text, and the diagram goes on. -/
private def bound {α : Type} (t : Syntax) (k : Expr → TermElabM α) : TermElabM (Except String α) := do
  try
    let seen := (← getThe Core.State).messages.toList.length
    let e ← withTheReader Term.Context (fun c => { c with errToSorry := false }) do
      let e ← elabTerm t none
      synthesizeSyntheticMVarsNoPostponing
      instantiateMVars e
    -- Some errors are logged and not thrown (a default instance that is not there).
    let logged := ((← getThe Core.State).messages.toList.drop seen).filter (·.severity matches .error)
    if let some m := logged.head? then return .error (← m.data.toString)
    if e.hasSyntheticSorry then return .error "the term does not elaborate"
    return .ok (← k e)
  catch ex =>
    logException ex
    return .error (← ex.toMessageData.toString)

/-- What the page shows of a term: itself, its type, and the declaration behind it. -/
private def describe (e : Expr) : MetaM Json := do
  let e ← instantiateMVars e
  let ty ← instantiateMVars (← inferType e)
  let (cn, decl, doc) ← declJson e
  return json% { term: $(← pp e), type: $(← pp ty), const: $(cn), decl: $(decl), doc: $(doc) }

/-- One end of an arrow against what it is drawn at: `ok`, `bad`, or `open`
when nothing is bound there yet. A fit is kept, so the two ends of a
polymorphic term are decided together. -/
private def side (found : Expr) (drawn? : Option Expr) : MetaM String := do
  match drawn? with
  | none => return "open"
  | some x => return if ← isDefEq found x then "ok" else "bad"

/-- The category laws, and how Lean tries each of them by itself. -/
private def lawNames : Array String := #["id_comp", "comp_id", "assoc"]

/-- Tries to prove the three category laws for the composition `s` on `V`, and
says which it could not. They are stated as `Category.mk` asks for them.
Nothing is kept of the attempt: no proof, no message. -/
private def unprovedLaws (V s : Expr) : TermElabM (Array String) := do
  let mut ty ← inferType (← mkAppOptM ``CategoryTheory.Category.mk #[V, some s])
  -- First as a category theorist would, then with the structure's own
  -- definitions in view: an arrow `f : X ⟶ Y` shown as what it is underneath.
  let tac ← `(tactic| (intros; first
    | aesop_cat
    | (dsimp [CategoryTheory.CategoryStruct.comp, CategoryTheory.CategoryStruct.id, Quiver.Hom] at * <;>
        first | rfl | (simp; done) | (simp [mul_assoc, add_assoc]; done) | ring | omega | grind)
    | (unfold_projs; first | rfl | (simp; done) | omega | ring | grind)))
  let mut failed := #[]
  for name in lawNames do
    let .forallE _ d b _ := ty | break
    ty := b
    let saved ← Term.saveState
    let ok ← tryCatchRuntimeEx
      (withCurrHeartbeats <| withTheReader Core.Context (fun c => { c with maxHeartbeats := 40000 * 1000 }) do
        let m ← mkFreshExprMVar d.cleanupAnnotations
        let seen := (← getThe Core.State).messages.toList.length
        let left ← Tactic.run m.mvarId! (Tactic.withoutRecover (Tactic.evalTactic tac))
        let errors := ((← getThe Core.State).messages.toList.drop seen).any (·.severity matches .error)
        pure (left.isEmpty && !errors && !(← instantiateMVars m).hasSorry))
      (fun _ => pure false)
    saved.restore
    unless ok do failed := failed.push name
  return failed

/-- Where the composition of `f`'s `⟶` comes from. `none` when there is nothing
to prove: a `Category` or a `Bicategory`, which carry their laws, or a bare
quiver, which has no composition to be wrong about. With a `CategoryStruct`
alone, the type and the structure: the laws are still to be proved. -/
private def lawless? (f : Expr) : MetaM (Option (Expr × Expr)) := do
  let t ← whnfR (← instantiateMVars (← inferType f))
  unless t.isAppOfArity ``Quiver.Hom 4 do return none
  let V := t.getArg! 0
  let inst := t.getArg! 1
  -- The structure this very arrow composes by, read off its `⟶`: the type may carry several.
  let u ← mkFreshLevelMVar
  let v ← mkFreshLevelMVar
  let s ← mkFreshExprMVar (mkApp (mkConst ``CategoryTheory.CategoryStruct [v, u]) V)
  let composes ← try isDefEq inst (mkApp2 (mkConst ``CategoryTheory.CategoryStruct.toQuiver [v, u]) V s) catch _ => pure false
  unless composes do return none
  let s ← instantiateMVars s
  if s.isMVar then return none
  let from? (cls : Name) (levels : Nat) (toStruct : Name) : MetaM Bool := do
    if (← whnfR s).isAppOf toStruct then return true
    try
      let ls ← (List.range levels).mapM fun _ => mkFreshLevelMVar
      let some c ← synthInstance? (mkApp (mkConst cls ls) V) | return false
      isDefEq s (← mkAppOptM toStruct #[V, some c])
    catch _ => return false
  if ← from? ``CategoryTheory.Category 2 ``CategoryTheory.Category.toCategoryStruct then return none
  if ← from? ``CategoryTheory.Bicategory 3 ``CategoryTheory.Bicategory.toCategoryStruct then return none
  return some (V, s)

/-- A drawn arrow that a commuting cell can run along: its item, its two ends, its term. -/
structure Arrow where
  k : Nat
  src : Name
  tgt : Name
  term : Expr

/-- The drawn arrows that `f` is, each with the way it is travelled. An arrow
bound to an isomorphism is travelled forwards as its `hom`, backwards as its
`inv`. Nothing is assigned: a term can be several arrows of the picture. -/
private def steps (arrows : Array Arrow) (f : Expr) (asWritten := false) : MetaM (Array (Nat × Name × Name)) := do
  let same (reducible : Bool) (t : Expr) : MetaM Bool := do
    let saved ← Meta.saveState
    let ok ← try (if reducible then withReducibleAndInstances (isDefEq f t) else isDefEq f t) catch _ => pure false
    saved.restore
    return ok
  let find (reducible : Bool) : MetaM (Array (Nat × Name × Name)) := do
    let mut found := #[]
    for a in arrows do
      let mut forms : Array (Expr × Name × Name) := #[(a.term, a.src, a.tgt)]
      if (← whnfR (← inferType a.term)).isAppOfArity ``CategoryTheory.Iso 4 then
        forms := forms.push (← mkAppM ``CategoryTheory.Iso.hom #[a.term], a.src, a.tgt)
        forms := forms.push (← mkAppM ``CategoryTheory.Iso.inv #[a.term], a.tgt, a.src)
      for (t, s, d) in forms do
        if ← same reducible t then found := found.push (a.k, s, d)
    return found
  -- The same maps as written first. Only if none is, the same after unfolding.
  let found ← find true
  if found.isEmpty && !asWritten then find false else return found

/-- A map without the coercions around it: `e.toMonoidHom` and `⇑e` are the arrow `e`. -/
private partial def bare (e : Expr) : MetaM Expr := do
  let e := e.consumeMData
  let some c := e.getAppFn.constName? | return e
  if e.getAppNumArgs == 0 then return e
  let projection := match c with
    | .str _ n => n.startsWith "to" && ((n.drop 2).front?.any Char.isUpper)
    | _ => false
  if projection || (← Meta.getCoeFnInfo? c).isSome then bare e.appArg! else return e

/-- The arrows a composite is made of, in the order they are travelled. An
identity is no step, and a composite that is drawn as one arrow is one step.
Categories compose with `≫`, functors with `⋙`, and bundled maps each with
their own `comp`, which like `∘` names the second map first. -/
private partial def factors (arrows : Array Arrow) (e : Expr) : MetaM (Array Expr) := do
  let e := (← instantiateMVars e).consumeMData
  let forwards := e.isAppOfArity ``CategoryTheory.CategoryStruct.comp 7 || e.isAppOfArity ``CategoryTheory.Functor.comp 8
  let backwards := !forwards && e.getAppNumArgs ≥ 2 && (match e.getAppFn.constName? with | some (.str _ "comp") => true | _ => false)
  if (forwards || backwards) && !(← steps arrows e true).isEmpty then return #[e]
  if forwards then return (← factors arrows e.appFn!.appArg!) ++ (← factors arrows e.appArg!)
  if backwards then return (← factors arrows e.appArg!) ++ (← factors arrows e.appFn!.appArg!)
  if e.isAppOfArity ``CategoryTheory.CategoryStruct.id 3 || e.isAppOfArity ``id 1
      || e.isAppOfArity ``CategoryTheory.Functor.id 2 then
    return #[]
  if (← steps arrows e true).isEmpty then
    let b ← bare e
    if b != e then return ← factors arrows b
  return #[e]

/-- The two paths of drawn arrows an equation `l = r` is between, as items:
both sides walk along arrows of the diagram, from the same object to the same
object. A side that is only a hypothesis of the proof (any arrow `h` such
that ...) is no path of its own, and the other side has to be one. -/
private def trace (objs : Array Name) (arrows : Array Arrow) (l r : Expr) : MetaM (Option (Array Nat × Array Nat)) := do
  -- `none` for a side that can be any arrow, or every walk it can be.
  let side (e : Expr) : MetaM (Option (Array (Name × Name × Array Nat))) := do
    let fs ← factors arrows e
    if fs.size == 1 && fs[0]!.getAppFn.isMVar then return none
    let mut ws : Array (Name × Name × Array Nat) := objs.map fun o => (o, o, #[])
    for f in fs do
      let c ← steps arrows f
      ws := ws.flatMap fun (s, d, ks) => c.filterMap fun (k, s', d') => if s' == d then some (s, d', ks.push k) else none
    return some ws
  match ← side l, ← side r with
  | none, none => return none
  | none, some b => return b[0]?.map fun (_, _, ks) => (#[], ks)
  | some a, none => return a[0]?.map fun (_, _, ks) => (ks, #[])
  | some a, some b =>
    for (s, d, ks) in a do
      for (s', d', ks') in b do
        if s == s' && d == d' && !(ks.isEmpty && ks'.isEmpty) then return some (ks, ks')
    return none

@[command_elab diagramCmd] def elabDiagram : CommandElab := fun stx => runTermElabM fun _ => do
  let title := stx[1].isStrLit?.getD ""
  -- The names an arrow can end at, and the names a 2-cell can: each with its term, once it has one that elaborates.
  let mut objs : Array (Name × Option Expr) := #[]
  let mut homs : Array (Name × Option Expr) := #[]
  -- Every arrow a commuting cell can run along.
  let mut arrows : Array Arrow := #[]
  -- Each composition without a `Category`, and the laws Lean could not prove of it: tried once.
  let tried ← IO.mkRef (#[] : Array (Expr × Array String))
  let mut out : Array Json := #[]
  for item in stx[2].getArgs do
    let k := item.getKind
    let arg (i : Nat) : Syntax := item[i]
    -- `(" := " term)?`: no children, or `:=` and the term.
    let term? (i : Nat) : Option Syntax := if (arg i).getNumArgs == 2 then some (arg i)[1] else none
    let whole ← rangeJson item
    if k == ``itemObj then
      -- obj id at ( r , c ) opts (:= t)?
      let id := (arg 1).getId
      let o := opts ((arg 8).getArgs.map (⟨·⟩))
      let j := (json% { kind: "obj", id: $(id), row: $(coord ⟨arg 4⟩), col: $(coord ⟨arg 6⟩), tex: $(o.tex) })
        |>.setObjVal! "item" whole |>.setObjVal! "at" (← spanJson (arg 3) (arg 7))
      if objs.any (·.1 == id) then
        logErrorAt (arg 1) m!"there is already an object named {id} in this diagram"
        out := out.push (j.mergeObj (json% { state: "error", why: $(s!"there is already an object named {id}") }))
        continue
      match term? 9 with
      | none =>
        logWarningAt item m!"object {id} is drawn but not bound to a term yet"
        objs := objs.push (id, none)
        out := out.push (j.mergeObj (json% { state: "hole", why: "not bound to a term yet" }))
      | some t =>
        let j := j.setObjVal! "range" (← rangeJson t)
        let r ← bound t fun e => do
          -- Something that is not a type but coerces to one (a submodule, a
          -- bundled category) stands for that type, so arrows can end at it.
          let e ← if (← isType e) then pure e else do
            match ← coerceToSort? e with
            | some e' => instantiateMVars e'
            | none => pure e
          return (e, ← describe e)
        match r with
        | .ok (e, d) =>
          objs := objs.push (id, some e)
          out := out.push ((j.mergeObj d).mergeObj (json% { state: "ok", why: null }))
        | .error why =>
          objs := objs.push (id, none)
          out := out.push (j.mergeObj (json% { state: "error", why: $(why) }))
    else if k == ``itemHom || k == ``itemCell then
      -- hom (name :)? a b opts (:= t)?        cell (name :)? f g opts (:= t)?
      let cell := k == ``itemCell
      let name? : Option Name := if (arg 1).getNumArgs == 2 then some (arg 1)[0].getId else none
      let a := arg 2
      let b := arg 3
      let o := opts ((arg 4).getArgs.map (⟨·⟩))
      let pool := if cell then homs else objs
      let ends := if cell then "arrow" else "object"
      let j := (json% {
          kind: $(if cell then "cell" else "hom"), name: $(name?), src: $(a.getId), tgt: $(b.getId),
          tex: $(o.tex), bend: $(o.bend), swap: $(o.swap), dashed: $(o.dashed) })
        |>.setObjVal! "item" whole
      let mut e? : Option Expr := none
      let mut j' := j
      let missing := #[a, b].filter fun x => !pool.any (·.1 == x.getId)
      if let some x := missing[0]? then
        for x in missing do
          logErrorAt x m!"no {ends} named {x.getId} above this {if cell then "2-cell" else "arrow"}"
        j' := j.mergeObj (json% { state: "error", why: $(s!"no {ends} named {x.getId} above it") })
        if let some t := term? 5 then j' := j'.setObjVal! "range" (← rangeJson t)
      else if name?.any fun n => homs.any (·.1 == n) || objs.any (·.1 == n) then
        logErrorAt (arg 1) m!"the name {name?.get!} is already used in this diagram"
        j' := j.mergeObj (json% { state: "error", why: $(s!"the name {name?.get!} is already used") })
      else match term? 5 with
        | none =>
          logWarningAt item m!"{if cell then "2-cell" else "arrow"} {a.getId} {if cell then "⇒" else "→"} {b.getId} is drawn but not bound to a term yet"
          j' := j.mergeObj (json% { state: "hole", why: "not bound to a term yet" })
        | some t =>
          let ea? := (pool.find? (·.1 == a.getId)).bind (·.2)
          let eb? := (pool.find? (·.1 == b.getId)).bind (·.2)
          let r ← bound t fun e => do
            match ← endpoints e cell with
            | none =>
              let ty ← instantiateMVars (← inferType e)
              logErrorAt t m!"can't read a source and target off{indentExpr ty}"
              return (e, (← describe e).mergeObj (json% { state: "error", why: $(s!"can't read a source and target off its type, {← pp ty}") }), "error")
            | some (d, c, how) =>
              let sa ← side d ea?
              let sb ← side c eb?
              let d ← instantiateMVars d
              let c ← instantiateMVars c
              let mut why : Array String := #[]
              let mut msg : MessageData := m!"this {if cell then "2-cell" else "arrow"} does not fit where it is drawn"
              if sa == "bad" then
                why := why.push s!"it starts at {← pp d}, but {a.getId} is {← pp ea?.get!}"
                msg := msg ++ m!"\nit starts at{indentExpr d}\nbut {a.getId} is{indentExpr ea?.get!}"
              if sb == "bad" then
                why := why.push s!"it ends at {← pp c}, but {b.getId} is {← pp eb?.get!}"
                msg := msg ++ m!"\nit ends at{indentExpr c}\nbut {b.getId} is{indentExpr eb?.get!}"
              let mut state := if sa == "bad" || sb == "bad" then "mismatch" else if sa == "open" || sb == "open" then "open" else "ok"
              let mut how := how
              if state == "mismatch" then logErrorAt t msg
              if state == "open" then
                if sa == "open" then why := why.push s!"{a.getId} is not bound yet: this starts at {← pp d}"
                if sb == "open" then why := why.push s!"{b.getId} is not bound yet: this ends at {← pp c}"
              -- It fits. Whether composing it means anything is the laws' to say.
              if state == "ok" then
                if let some (V, s) ← lawless? e then
                  let failed ← match (← tried.get).find? (·.1 == s) with
                    | some (_, failed) => pure failed
                    | none => do
                      let failed ← unprovedLaws V s
                      tried.modify (·.push (s, failed))
                      pure failed
                  if failed.isEmpty then
                    how := s!"{how}, laws proved by Lean"
                  else
                    let which := ", ".intercalate failed.toList
                    let all := failed.size == lawNames.size
                    state := "loose"
                    how := "arrow, laws unproved"
                    why := why.push s!"{← pp V} has a composition and no Category instance, and Lean could not prove {if all then "any of its laws" else which} by itself, so it is not known to be a category"
                    logWarningAt t m!"this {if cell then "2-cell" else "arrow"} composes by a bare CategoryStruct on{indentExpr V}\nand Lean could not prove {which} for it by itself. Give it a Category instance with the proofs, or it is not known to be a category"
              let whyJ : Json := if why.isEmpty then Json.null else Json.str ("; ".intercalate why.toList)
              return (e, (← describe e).mergeObj (json% {
                state: $(state), why: $(whyJ), how: $(how),
                dom: $(← pp d), cod: $(← pp c), srcFit: $(sa), tgtFit: $(sb) }), state)
          match r with
          | .ok (e, d, st) =>
            e? := some e
            if !cell && st != "mismatch" && st != "error" then
              arrows := arrows.push { k := out.size, src := a.getId, tgt := b.getId, term := e }
            j' := (j.mergeObj d).setObjVal! "range" (← rangeJson t)
          | .error why =>
            j' := (j.mergeObj (json% { state: "error", why: $(why) })).setObjVal! "range" (← rangeJson t)
      if !cell then
        if let some n := name? then homs := homs.push (n, e?)
      out := out.push j'
    else if k == ``itemComm then
      -- comm at ( r , c ) opts (:= t)?
      let o := opts ((arg 7).getArgs.map (⟨·⟩))
      let j := (json% { kind: "comm", row: $(coord ⟨arg 3⟩), col: $(coord ⟨arg 5⟩), tex: $(o.tex) })
        |>.setObjVal! "item" whole |>.setObjVal! "at" (← spanJson (arg 2) (arg 6))
      match term? 8 with
      | none =>
        logWarningAt item m!"this cell is drawn as commuting but not bound to a proof yet"
        out := out.push (j.mergeObj (json% { state: "hole", why: "not bound to a proof yet" }))
      | some t =>
        let j := j.setObjVal! "range" (← rangeJson t)
        let r ← bound t fun e => do
          let ty ← instantiateMVars (← inferType e)
          let d ← describe e
          unless ← isProp ty do
            logErrorAt t "a commuting cell is bound to a proof, and this is not one"
            return d.mergeObj (json% { state: "mismatch", why: "a commuting cell is bound to a proof, and this is not one" })
          -- What it concludes, whatever it assumes on the way.
          let (_, _, raw) ← forallMetaTelescope ty
          let body ← whnfR raw
          let differ (p : Expr) : Bool := p.ne?.isSome || (p.not?.bind (·.eq?)).isSome
          if differ raw || differ body then
            let why := "a commuting cell says two paths are equal, and this proves two things are different"
            logErrorAt t m!"{why}:{indentExpr ty}"
            return d.mergeObj (json% { state: "mismatch", why: $(why) })
          let loose (why : String) : TermElabM Json := do
            logWarningAt t m!"{why}:{indentExpr ty}"
            return d.mergeObj (json% { state: "loose", why: $(why) })
          let some (_, l, r) := body.eq?
            | loose "this is a proof, and not of an equation, so Lean has not checked that anything here commutes"
          match ← trace (objs.map (·.1)) arrows l r with
          | some (ls, rs) => return d.mergeObj (json% { state: "ok", why: null, lhs: $(ls), rhs: $(rs) })
          | none => loose "this is an equation, and its two sides are not two paths along the arrows drawn here, so Lean has not checked that it is about them"
        match r with
        | .ok d => out := out.push (j.mergeObj d)
        | .error why => out := out.push (j.mergeObj (json% { state: "error", why: $(why) }))
    else throwUnsupportedSyntax
  let whole ← rangeJson stx
  logInfo m!"⟦diagram⟧{(json% { title: $(title), range: $(whole), titleAt: $(← rangeJson stx[1]), items: $(out) }).compress}"

end Diagram
