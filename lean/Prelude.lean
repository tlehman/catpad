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

Every item is drawn, and every item is in one of five states:

  ok        bound to a term, and the term fits where it is drawn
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
2-morphism, or an equation. `comm` binds a proof, and its statement is what
the cell means.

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

@[command_elab diagramCmd] def elabDiagram : CommandElab := fun stx => runTermElabM fun _ => do
  let title := stx[1].isStrLit?.getD ""
  -- The names an arrow can end at, and the names a 2-cell can: each with its term, once it has one that elaborates.
  let mut objs : Array (Name × Option Expr) := #[]
  let mut homs : Array (Name × Option Expr) := #[]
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
              return (e, (← describe e).mergeObj (json% { state: "error", why: $(s!"can't read a source and target off its type, {← pp ty}") }))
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
              let state := if sa == "bad" || sb == "bad" then "mismatch" else if sa == "open" || sb == "open" then "open" else "ok"
              if state == "mismatch" then logErrorAt t msg
              if state == "open" then
                if sa == "open" then why := why.push s!"{a.getId} is not bound yet: this starts at {← pp d}"
                if sb == "open" then why := why.push s!"{b.getId} is not bound yet: this ends at {← pp c}"
              let whyJ : Json := if why.isEmpty then Json.null else Json.str ("; ".intercalate why.toList)
              return (e, (← describe e).mergeObj (json% {
                state: $(state), why: $(whyJ), how: $(how),
                dom: $(← pp d), cod: $(← pp c), srcFit: $(sa), tgtFit: $(sb) }))
          match r with
          | .ok (e, d) =>
            e? := some e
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
          let isProof ← isProp ty
          unless isProof do logErrorAt t "a commuting cell is bound to a proof, and this is not one"
          return (← describe e).mergeObj (if isProof then json% { state: "ok", why: null }
            else json% { state: "mismatch", why: "a commuting cell is bound to a proof, and this is not one" })
        match r with
        | .ok d => out := out.push (j.mergeObj d)
        | .error why => out := out.push (j.mergeObj (json% { state: "error", why: $(why) }))
    else throwUnsupportedSyntax
  let whole ← rangeJson stx
  logInfo m!"⟦diagram⟧{(json% { title: $(title), range: $(whole), titleAt: $(← rangeJson stx[1]), items: $(out) }).compress}"

end Diagram
