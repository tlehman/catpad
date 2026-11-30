/-
The diagram language. Elaborated once on top of `import Mathlib`; every buffer
the explorer checks is elaborated on top of this.

  diagram "title"
    obj A at (0, 0) := V × V
    obj B at (0, 1) tex r"\mathbb{Z}" := ℤ
    hom A B := f
    comm at (0.5, 0.5) := f_natural

Every item is bound to a Lean term. `obj` terms are elaborated and their types
recorded. `hom A B := f` also checks that `f` really goes from the term bound
to `A` to the term bound to `B`: as a function, a bundled map (anything with a
`FunLike` instance), a morphism in a category, or a functor. `comm` binds a
proof, and its statement is what the cell means.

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
syntax (name := itemObj) &"obj" ident " at " "(" diagCoord "," diagCoord ")" diagOpt* " := " term : diagItem
syntax (name := itemHom) &"hom" ident ident diagOpt* " := " term : diagItem
syntax (name := itemComm) &"comm" " at " "(" diagCoord "," diagCoord ")" diagOpt* " := " term : diagItem

syntax (name := diagramCmd) "diagram " str withPosition((colGe diagItem)+) : command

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

/-- The source and target of `f`, read off its type. -/
private def endpoints (f : Expr) : MetaM (Option (Expr × Expr × String)) := do
  let t ← whnfR (← instantiateMVars (← inferType f))
  if let .forallE _ d b _ := t then
    if !b.hasLooseBVars then return some (d, b, "function")
  if t.isAppOfArity ``Quiver.Hom 4 then
    return some (t.getArg! 2, t.getArg! 3, "morphism")
  if t.isAppOfArity ``CategoryTheory.Functor 4 then
    return some (t.getArg! 0, t.getArg! 2, "functor")
  try
    let α ← mkFreshTypeMVar
    let β ← mkFreshTypeMVar
    let cls ← mkAppM ``FunLike #[t, α, β]
    let some _ ← synthInstance? cls | return none
    return some (← instantiateMVars α, ← instantiateMVars β, "bundled map")
  catch _ => return none

@[command_elab diagramCmd] def elabDiagram : CommandElab := fun stx => runTermElabM fun _ => do
  let title := stx[1].isStrLit?.getD ""
  let items : Array (TSyntax `diagItem) := stx[2].getArgs.map (⟨·⟩)
  let mut objs : Array (Name × Expr) := #[]
  let mut out : Array Json := #[]
  for item in items do
    let k := item.raw.getKind
    let arg (i : Nat) : Syntax := item.raw[i]
    if k == ``itemObj then
      -- obj id at ( r , c ) opts := t
      let id : Ident := ⟨arg 1⟩
      let r : TSyntax `diagCoord := ⟨arg 4⟩
      let c : TSyntax `diagCoord := ⟨arg 6⟩
      let t : Term := ⟨arg 10⟩
      let o := opts ((arg 8).getArgs.map (⟨·⟩))
      let range ← rangeJson t
      let (e, j) ← show TermElabM _ from do
        let e ← elabTerm t none
        synthesizeSyntheticMVarsNoPostponing
        let e ← instantiateMVars e
        -- Something that is not a type but coerces to one (a submodule, a
        -- bundled category) stands for that type, so arrows can end at it.
        let e ← if (← isType e) then pure e else do
          match ← coerceToSort? e with
          | some e' => instantiateMVars e'
          | none => pure e
        let ty ← instantiateMVars (← inferType e)
        let (cn, decl, doc) ← declJson e
        return (e, json% {
          kind: "obj", id: $(id.getId), row: $(coord r), col: $(coord c),
          tex: $(o.tex), term: $(← pp e), type: $(← pp ty),
          const: $(cn), decl: $(decl), doc: $(doc) })
      objs := objs.push (id.getId, e)
      out := out.push (j.setObjVal! "range" range |>.setObjVal! "item" (← rangeJson item)
        |>.setObjVal! "at" (← spanJson (arg 3) (arg 7)))
    else if k == ``itemHom then
      -- hom a b opts := t
      let a : Ident := ⟨arg 1⟩
      let b : Ident := ⟨arg 2⟩
      let t : Term := ⟨arg 5⟩
      let o := opts ((arg 3).getArgs.map (⟨·⟩))
      let range ← rangeJson t
      let some (_, ea) := objs.find? (·.1 == a.getId)
        | logErrorAt a m!"no object named {a.getId} above this arrow"; continue
      let some (_, eb) := objs.find? (·.1 == b.getId)
        | logErrorAt b m!"no object named {b.getId} above this arrow"; continue
      let (j, err) ← show TermElabM _ from do
        let e ← elabTerm t none
        synthesizeSyntheticMVarsNoPostponing
        let e ← instantiateMVars e
        let ty ← instantiateMVars (← inferType e)
        let (cn, decl, doc) ← declJson e
        let (ok, how, err) ← do
          match ← endpoints e with
          | none => pure (false, "", some m!"can't read a source and target off{indentExpr ty}")
          | some (d, cod, how) =>
            let okA ← withoutModifyingState (isDefEq d ea)
            let okB ← withoutModifyingState (isDefEq cod eb)
            if okA && okB then pure (true, how, none)
            else pure (false, how, some m!"this arrow is drawn from{indentExpr ea}\nto{indentExpr eb}\nbut the term goes from{indentExpr d}\nto{indentExpr cod}")
        return (json% {
          kind: "hom", id: $(s!"{a.getId}→{b.getId}#{range.compress.hash}"),
          src: $(a.getId), tgt: $(b.getId), ok: $(ok), how: $(how),
          tex: $(o.tex), bend: $(o.bend), swap: $(o.swap), dashed: $(o.dashed),
          term: $(← pp e), type: $(← pp ty),
          const: $(cn), decl: $(decl), doc: $(doc) }, err)
      if let some err := err then logErrorAt t err
      out := out.push (j.setObjVal! "range" range |>.setObjVal! "item" (← rangeJson item))
    else if k == ``itemComm then
      -- comm at ( r , c ) opts := t
      let r : TSyntax `diagCoord := ⟨arg 3⟩
      let c : TSyntax `diagCoord := ⟨arg 5⟩
      let t : Term := ⟨arg 9⟩
      let o := opts ((arg 7).getArgs.map (⟨·⟩))
      let range ← rangeJson t
      let j ← show TermElabM _ from do
        let e ← elabTerm t none
        synthesizeSyntheticMVarsNoPostponing
        let e ← instantiateMVars e
        let ty ← instantiateMVars (← inferType e)
        let isProof ← isProp ty
        let (cn, decl, doc) ← declJson e
        return json% {
          kind: "comm", id: $(s!"comm#{range.compress.hash}"), row: $(coord r), col: $(coord c),
          ok: $(isProof), tex: $(o.tex), term: $(← pp e), type: $(← pp ty),
          const: $(cn), decl: $(decl), doc: $(doc) }
      unless (j.getObjValAs? Bool "ok").toOption.getD false do
        logErrorAt t "a commuting cell is bound to a proof, and this is not one"
      out := out.push (j.setObjVal! "range" range |>.setObjVal! "item" (← rangeJson item)
        |>.setObjVal! "at" (← spanJson (arg 2) (arg 6)))
    else throwUnsupportedSyntax
  let whole ← rangeJson stx
  logInfo m!"⟦diagram⟧{(json% { title: $(title), range: $(whole), items: $(out) }).compress}"

end Diagram
