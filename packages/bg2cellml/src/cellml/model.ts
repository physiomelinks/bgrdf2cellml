/**
 * The CellML 2.0 model for a bond graph model, built with libCellML: its
 * units, and one `main` component holding every variable. Ported from
 * `CellMLModel` in `cellml/__init__.py`, which wrote CellML 1.1 with lxml.
 *
 * As in Python, `main` holds the variable of integration, then the domain
 * constants of each element's domain, then every element and junction
 * variable sorted by `symbolSortKey`. A symbol is written once: the first
 * element or junction to have it, in model order, is the one recorded.
 *
 * Differences from Python, on purpose:
 * - Units are named as `@physiomelinks/cellml-units` names them (`C_per_s`,
 *   not `coulomb_per_second`), and a variable whose units are a CellML
 *   built-in (`coulomb`, `farad`) uses it without a definition.
 * - There is no `dim` units: CellML 2.0 has `dimensionless` built in.
 * - Prefixed and scaled units are defined (Python recurses forever), and
 *   initial values are in the variable's units (Python writes them as given).
 * - Domain constants come in the order the framework holds them, which is by
 *   name (`F`, `RT`), where Python's follows its query (`RT`, `F`).
 */

import {
  CELLML_BUILT_IN_UNITS,
  UcumError,
  compatible,
  convertValue,
  toCellMLUnits,
  unitsName,
  type Component,
  type LibCellML,
  type Model,
  type Units,
} from '@physiomelinks/cellml-units'

import { variables as variablesOf } from '@physiomelinks/math-ast'

import type { Domain, DomainConstant } from '../framework/framework.js'
import { VOI_NAME } from '../framework/templates.js'
import { addEquations, type CellMLEquation } from './equations.js'
import { cleanName, type Value, type VariableDefinition } from '../framework/variables.js'
import type { IssueLog } from '../issues.js'
import type { BondgraphElement, ModelVariable } from '../model/elements.js'
import type { BondgraphJunction } from '../model/junctions.js'
import type { BondgraphModel, ModelConstantValue } from '../model/model.js'
import { prettyUri } from '../model/names.js'

/** The one component's name unless another is given, as in Python. */
export const MAIN_COMPONENT = 'main'

/** The variable of integration's units, as Python's `VOI_UCUMUNIT`. */
export const VOI_UNITS = 's'

/**
 * Python's `symbol_sort_key`: a flow or potential sorts with what it belongs
 * to, so `u_R_0` and `v_R_0` (keys `R_0u_`, `R_0v_`) come just before `R_R_0`.
 */
export function symbolSortKey(symbol: string): string {
  const head = symbol.slice(0, 2)
  return head === 'u_' || head === 'v_' ? symbol.slice(2) + head : symbol
}

/** Python sorts strings by code point; for the ASCII names of a model, that's UTF-16 order. */
const byKey = (a: string, b: string): number => {
  const [ka, kb] = [symbolSortKey(a), symbolSortKey(b)]
  return ka < kb ? -1 : ka > kb ? 1 : 0
}

/**
 * The CellML model's name: `BG_` and the last part of the model's IRI before
 * any `.`, as Python's `CellMLModel` (`#RC_circuit` gives `BG_RC_circuit`).
 * Anything still not allowed in a CellML identifier is dropped.
 */
export function cellmlModelName(iri: string): string {
  const fragment = iri.includes('#') ? iri.slice(iri.lastIndexOf('#') + 1) : iri.slice(iri.lastIndexOf('/') + 1)
  const name = cleanName(fragment.split('.')[0]!)
  return `BG_${name.replace(/[^A-Za-z0-9_]/g, '')}`
}

/** What a CellML variable was made from. */
export type CellMLVariableKind = 'voi' | 'constant' | 'variable'

/** A variable of the component, and where it came from. */
export interface CellMLVariable {
  /** Its name in CellML: the model variable's symbol. */
  readonly name: string
  /** Its `id`, `<component>-<name>` (`main-<name>` as in Python); the metadata refers to it. */
  readonly id: string
  readonly kind: CellMLVariableKind
  /** The UCUM code of its units. */
  readonly ucum: string
  /** The name of its units in the CellML model: a built-in, or one the model defines. */
  readonly units: string
  /** Its initial value, in its units. */
  readonly initialValue?: number
  /** The `bgf:` type of a model variable, such as `bgf:FlowVariable`. */
  readonly type?: string
  /** The model variable, for elements' and junctions' variables. */
  readonly variable?: ModelVariable
  /** The first element or junction to have the variable. */
  readonly source?: BondgraphElement | BondgraphJunction
}

/**
 * Units a host application already has, from its CellML, by name: the first
 * definition of a name is the one kept. Free them with `delete()`.
 */
export class KnownUnits {
  readonly #models: Model[] = []
  readonly #units = new Map<string, Units>()

  /** Read the units of each CellML document; one that doesn't parse is reported as a warning in `log`. */
  constructor(libcellml: LibCellML, cellml: string | readonly string[], log?: IssueLog) {
    const documents = typeof cellml === 'string' ? [cellml] : cellml
    documents.forEach((document, index) => {
      const parser = new libcellml.Parser(false)
      try {
        const model = parser.parseModel(document)
        this.#models.push(model)
        const issues = Array.from({ length: parser.issueCount() }, (_, i) => parser.issue(i))
        const error = issues.find((issue) => issue.level().value === libcellml.Issue.Level.ERROR.value)
        if (error !== undefined) {
          const label = typeof cellml === 'string' ? 'knownUnits' : `knownUnits[${index}]`
          log?.reportIssue({ message: `${label} isn't valid CellML: ${error.description()}`, severity: 'warning', stage: 'units' })
        }
        for (const issue of issues) issue.delete?.()
        for (let i = 0; i < model.unitsCount(); i += 1) {
          const units = model.unitsByIndex(i)
          if (units === null) continue
          if (this.#units.has(units.name())) units.delete?.()
          else this.#units.set(units.name(), units)
        }
      } finally {
        parser.delete?.()
      }
    })
  }

  /** The units with a name, if there are any. */
  get(name: string): Units | undefined {
    return this.#units.get(name)
  }

  delete(): void {
    for (const units of this.#units.values()) units.delete?.()
    for (const model of this.#models) model.delete?.()
    this.#units.clear()
    this.#models.length = 0
  }
}

/**
 * Units definitions for a CellML model, one per distinct UCUM code, named by
 * `unitsName`. Codes with the same name and the same units (`mol/s`,
 * `s-1.mol`) share a definition; a different one gets a numbered name. So
 * does a name `known` gives different units, which is recorded in `renamed`.
 */
export class UnitsDefinitions {
  readonly #libcellml: LibCellML
  readonly #model: Model
  readonly #known: KnownUnits | undefined
  /** UCUM code to CellML name. */
  readonly #names = new Map<string, string>()
  readonly #renamed = new Map<string, string>()

  constructor(libcellml: LibCellML, model: Model, known?: KnownUnits) {
    this.#libcellml = libcellml
    this.#model = model
    this.#known = known
  }

  /** Each units name the known units define differently, and the name the model gives those units instead. */
  get renamed(): ReadonlyMap<string, string> {
    return this.#renamed
  }

  /** The CellML units for a UCUM code, adding a definition to the model if it needs one. Throws a `UcumError` for codes CellML can't express. */
  unitsFor(code: string): string {
    const known = this.#names.get(code)
    if (known !== undefined) return known

    const libcellml = this.#libcellml
    const name = unitsName(code)
    const units = toCellMLUnits(libcellml, code, name)
    if (units === undefined) {
      // A built-in, or dimensionless
      this.#names.set(code, name)
      return name
    }
    try {
      // The first of name, name_1, name_2, ... that is these units or is free, and isn't known as other units
      const taken = new Set(this.#definedNames())
      let clashed = false
      for (let counter = 0; ; counter += 1) {
        const candidate = counter === 0 ? name : `${name}_${counter}`
        if (CELLML_BUILT_IN_UNITS.has(candidate)) continue
        const knownUnits = this.#known?.get(candidate)
        if (knownUnits !== undefined && !libcellml.Units.equivalent(knownUnits, units)) {
          clashed = true
          continue
        }
        if (!taken.has(candidate)) {
          units.setName(candidate)
          this.#model.addUnits(units)
          return this.#name(code, name, candidate, clashed)
        }
        const existing = this.#model.unitsByName(candidate)!
        const same = libcellml.Units.equivalent(existing, units)
        existing.delete?.()
        if (same) return this.#name(code, name, candidate, clashed)
      }
    } finally {
      units.delete?.()
    }
  }

  /** Record `candidate` as the units for `code`, and as a rename of `name` if a known units' name was skipped. */
  #name(code: string, name: string, candidate: string, clashed: boolean): string {
    this.#names.set(code, candidate)
    if (clashed && !this.#renamed.has(name)) this.#renamed.set(name, candidate)
    return candidate
  }

  #definedNames(): string[] {
    const names: string[] = []
    for (let index = 0; index < this.#model.unitsCount(); index += 1) {
      const units = this.#model.unitsByIndex(index)
      if (units === null) continue
      names.push(units.name())
      units.delete?.()
    }
    return names
  }
}

/** The CellML model being built for a bond graph model. Later stages add equations and metadata to it. */
export interface CellMLModelBuild {
  /** The libCellML model. The caller frees it with `delete()`. */
  readonly model: Model
  readonly component: Component
  /** The component's name and id, `main` unless another is given. */
  readonly componentName: string
  /** The component's variables, in order. */
  readonly variables: readonly CellMLVariable[]
  readonly units: UnitsDefinitions
  /** The equations written into the component, in order. */
  readonly equations: readonly CellMLEquation[]
}

interface Candidate {
  readonly name: string
  readonly kind: CellMLVariableKind
  readonly ucum: string
  readonly value?: Value
  readonly type?: string
  readonly variable?: ModelVariable
  readonly source?: BondgraphElement | BondgraphJunction
  /** For messages: `variable k of b (#model_b)`, `constant RT of #Chemical`. */
  readonly label: string
}

const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

export interface BuildOptions {
  /** The component's name and id, a CellML identifier; `main` if not given. */
  componentName?: string
  /** CellML documents whose units the host already has; see `UnitsDefinitions`. */
  knownUnits?: string | readonly string[]
  /** Declare every variable `interface="public"`, so the component can be connected to others. */
  publicInterfaces?: boolean
  /** Write the equations in sections by role, ODEs last, with no comments, rather than in Python's groups (`convert()`). */
  sections?: boolean
}

/**
 * Build the CellML model's units and its component's variables (plan chunk
 * 6.1), and its equations (6.2, `equations.ts`). Problems are reported in
 * `log`; a variable or equation with one is left out.
 */
export function buildCellMLModel(libcellml: LibCellML, model: BondgraphModel, log: IssueLog, options: BuildOptions = {}): CellMLModelBuild {
  const componentName = options.componentName ?? MAIN_COMPONENT
  const cellml = new libcellml.Model()
  cellml.setName(cellmlModelName(model.iri))
  const component = new libcellml.Component()
  component.setName(componentName)
  component.setId(componentName)
  cellml.addComponent(component)
  const known = options.knownUnits === undefined ? undefined : new KnownUnits(libcellml, options.knownUnits, log)
  try {
    const units = new UnitsDefinitions(libcellml, cellml, known)

    // libCellML's Analyser can't type a `t` no equation uses, as in a model with no storage.
    const usesVoi = model.equations.some(({ equation }) => variablesOf(equation).includes(VOI_NAME))
    const variables: CellMLVariable[] = []
    for (const candidate of collectVariables(libcellml, model, log)) {
      if (candidate.kind === 'voi' && !usesVoi) continue
      const variable = makeVariable(libcellml, component, componentName, units, candidate, log, options.publicInterfaces ?? false)
      if (variable !== undefined) variables.push(variable)
    }
    cellml.linkUnits()

    const equations: CellMLEquation[] = []
    const build: CellMLModelBuild = { model: cellml, component, componentName, variables, units, equations }
    equations.push(...addEquations(build, model, log, { sections: options.sections ?? false }))
    for (const [original, renamed] of units.renamed) {
      log.reportIssue({
        message: `Units ${original} are named ${renamed}, as the known units ${original} are different`,
        severity: 'info',
        stage: 'units',
      })
    }
    return build
  } finally {
    known?.delete()
  }
}

/** The component's variables, in Python's order, each symbol once. */
function collectVariables(libcellml: LibCellML, model: BondgraphModel, log: IssueLog): Candidate[] {
  const fixed = new Map<string, Candidate>()
  fixed.set(VOI_NAME, { name: VOI_NAME, kind: 'voi', ucum: VOI_UNITS, label: `the variable of integration ${VOI_NAME}` })

  // The model's own value of a constant (`bgf:constantValue`) replaces the template's
  const constantValues: readonly ModelConstantValue[] = model.constantValues ?? []
  const used = new Set<ModelConstantValue>()
  const given = (constant: DomainConstant, element: BondgraphElement): Value | undefined => {
    const own = constantValues.find((value) => value.name === constant.name && (value.domain === undefined || value.domain === element.domain.iri))
    if (own === undefined) return undefined
    if (constant.fixed === true || constant.definedBy !== undefined) {
      if (!used.has(own)) log.report(`The model can't give constant ${constant.name} a value: ${notSettable(constant, element.domain)}`, model.iri)
      used.add(own)
      return undefined
    }
    used.add(own)
    if (own.value.units !== undefined && !compatible(libcellml, own.value.units, constant.units)) {
      log.reportIssue({
        message: `The model's value of constant ${constant.name} is in ${own.value.units}, which can't be converted to ${constant.units}, the units of ${prettyUri(element.domain.iri)}'s`,
        stage: 'units',
        subject: model.iri,
      })
      return undefined
    }
    return own.value
  }

  for (const element of model.elements.values()) {
    for (const constant of element.domain.constants) {
      const own = given(constant, element)
      const candidate = constantCandidate(own === undefined ? constant : { ...constant, value: own }, element)
      const known = fixed.get(constant.name)
      if (known === undefined) fixed.set(constant.name, candidate)
      else checkSame(libcellml, known, candidate, log)
    }
  }
  for (const value of constantValues) {
    if (used.has(value)) continue
    const where = value.domain === undefined ? 'a domain of the model\'s elements' : prettyUri(value.domain)
    log.report(`The model gives a value to constant ${value.name}, which isn't a constant of ${where}`, model.iri)
  }

  const found = new Map<string, Candidate>()
  const add = (variable: ModelVariable, source: BondgraphElement | BondgraphJunction): void => {
    const candidate: Candidate = {
      name: variable.symbol,
      kind: 'variable',
      ucum: variable.units,
      ...(variable.value === undefined ? {} : { value: variable.value }),
      ...(variable.type === undefined ? {} : { type: variable.type }),
      variable,
      source,
      label: `variable ${variable.symbol} of ${source.symbol} (${prettyUri(source.iri)})`,
    }
    const clash = fixed.get(candidate.name)
    if (clash !== undefined) {
      log.report(`${capitalise(candidate.label)} has the same name as ${clash.label}`, source.iri)
      return
    }
    const known = found.get(candidate.name)
    if (known === undefined) found.set(candidate.name, candidate)
    else if (known.variable !== variable) checkSame(libcellml, known, candidate, log)
  }
  for (const element of model.elements.values()) {
    for (const variable of element.variables.values()) add(variable, element)
  }
  for (const junction of model.junctions.values()) {
    for (const variable of junction.variables.values()) add(variable, junction)
  }

  const sorted = [...found.values()].sort((a, b) => byKey(a.name, b.name))
  return [...fixed.values(), ...sorted]
}

/** Why a model can't set a constant: it is fixed, or defined by others, which it names those it can set of. */
function notSettable(constant: DomainConstant, domain: Domain): string {
  const where = prettyUri(domain.iri)
  if (constant.definedBy === undefined) return `it is a fixed constant of ${where}`
  const from = variablesOf(constant.definedBy.right)
  const settable = domain.constants.filter((other) => from.includes(other.name) && other.fixed !== true && other.definedBy === undefined)
  const instead = settable.length === 0 ? '' : `; give ${settable.map((other) => other.name).join(' or ')} instead`
  return `${where} defines it from ${from.join(' and ')}${instead}`
}

function constantCandidate(constant: VariableDefinition, element: BondgraphElement): Candidate {
  return {
    name: constant.name,
    kind: 'constant',
    ucum: constant.units,
    ...(constant.value === undefined ? {} : { value: constant.value }),
    label: `constant ${constant.name} of ${prettyUri(element.domain.iri)}`,
  }
}

/**
 * Two variables with one symbol become one CellML variable, as in Python,
 * which keeps the first. That's only right if they have the same units and
 * value; report it if they don't.
 */
function checkSame(libcellml: LibCellML, first: Candidate, second: Candidate, log: IssueLog): void {
  let same: boolean
  try {
    same =
      (first.ucum === second.ucum ||
        (compatible(libcellml, first.ucum, second.ucum) && convertValue(libcellml, 1, first.ucum, second.ucum) === 1)) &&
      (first.value === undefined || second.value === undefined
        ? first.value === second.value
        : valueIn(libcellml, first.value, first.ucum) === valueIn(libcellml, second.value, first.ucum))
  } catch {
    same = false
  }
  if (!same) {
    log.report(`${capitalise(second.label)} differs from ${first.label}: ${describe(second)} != ${describe(first)}`, second.source?.iri)
  }
}

const describe = (candidate: Candidate): string =>
  candidate.value === undefined
    ? `units ${candidate.ucum}, no value`
    : `units ${candidate.ucum}, value ${candidate.value.magnitude} ${candidate.value.units ?? candidate.ucum}`

function makeVariable(
  libcellml: LibCellML,
  component: Component,
  componentName: string,
  units: UnitsDefinitions,
  candidate: Candidate,
  log: IssueLog,
  publicInterface: boolean,
): CellMLVariable | undefined {
  const subject = candidate.source?.iri
  let unitsNameInModel: string
  let initialValue: number | undefined
  try {
    unitsNameInModel = units.unitsFor(candidate.ucum)
    if (candidate.value !== undefined) initialValue = valueIn(libcellml, candidate.value, candidate.ucum)
  } catch (error) {
    const message = error instanceof UcumError ? error.message : String(error)
    log.reportIssue({
      message: `${capitalise(candidate.label)}: ${message}`,
      ...(error instanceof UcumError ? { stage: 'units' } : {}),
      ...(subject === undefined ? {} : { subject }),
      cause: error,
    })
    return undefined
  }
  if (initialValue !== undefined && !Number.isFinite(initialValue)) {
    log.report(`${capitalise(candidate.label)} has a value that isn't a finite number`, subject)
    return undefined
  }

  const id = `${componentName}-${candidate.name}`
  const variable = new libcellml.Variable()
  variable.setName(candidate.name)
  variable.setId(id)
  variable.setUnitsByName(unitsNameInModel)
  if (initialValue !== undefined) variable.setInitialValueByDouble(initialValue)
  if (publicInterface) variable.setInterfaceTypeByString('public')
  component.addVariable(variable)
  variable.delete?.()

  return {
    name: candidate.name,
    id,
    kind: candidate.kind,
    ucum: candidate.ucum,
    units: unitsNameInModel,
    ...(initialValue === undefined ? {} : { initialValue }),
    ...(candidate.type === undefined ? {} : { type: candidate.type }),
    ...(candidate.variable === undefined ? {} : { variable: candidate.variable }),
    ...(candidate.source === undefined ? {} : { source: candidate.source }),
  }
}

/** A value in the variable's units. Model values already are (5.4); a constant's may not be. */
function valueIn(libcellml: LibCellML, value: Value, units: string): number {
  return value.units === undefined || value.units === units ? value.magnitude : convertValue(libcellml, value.magnitude, value.units, units)
}

/** Frees a build's libCellML objects. */
export function freeBuild(build: CellMLModelBuild): void {
  build.component.delete?.()
  build.model.delete?.()
}
