/**
 * A model's own value of a domain constant (`bgf:constantValue`), such as the
 * chemical domain's temperature `T`, replaces the template's in the CellML,
 * and `RT = R*T` follows it. A model without one gives the CellML it always
 * has. The gas constant `R` is fixed and `RT` is defined by `R` and `T`, so a
 * value for either is refused.
 */

import { readFileSync } from 'node:fs'

import type { LibCellML } from '@physiomelinks/cellml-units'
import { DOMParser } from '@xmldom/xmldom'
import createLibCellML from 'libcellml.js'
import * as oxigraph from 'oxigraph'
import { beforeAll, describe, expect, it } from 'vitest'

import { Converter, type ConversionResult, type ConvertOptions, type Runtime } from '../src/index.js'
import { REPO_ROOT, frameworkSource } from './reference.js'
import { loadLibOpenCOR, simulate, type LibOpenCOR } from './simulate.js'

let converter: Converter
let loc: LibOpenCOR

beforeAll(async () => {
  const libcellml = (await createLibCellML()) as unknown as LibCellML
  const runtime: Runtime = { libcellml, oxigraph, domParser: new DOMParser() as never }
  converter = new Converter(runtime)
  expect(converter.loadFramework(frameworkSource())).toEqual([])
  loc = await loadLibOpenCOR()
})

const SOURCE_URI = 'https://example.org/models/constants.ttl'
/** S1 -> Rx R1 -> S2 through a voltage source, whose rates depend on RT: exp(500 J/mol / RT) times the reaction's own. */
const MODEL = readFileSync(`${REPO_ROOT}packages/bg2cellml/test/models/flows/voltage_source_forward.ttl`, 'utf8')
const R = 8.314462618
const TEMPLATE_T = 310.15
const MODEL_T = 308

const withConstant = (value: string): string => `${MODEL}\n:model bgf:constantValue [ ${value} ] .\n`
const convert = (source: string, options: ConvertOptions = {}): Promise<ConversionResult> =>
  converter.convert(source, { sourceUri: SOURCE_URI, rdfSource: true, ...options })

/** A CellML variable's initial value, or undefined if it has none. */
const initial = (cellml: string, name: string): number | undefined => {
  const variable = new RegExp(`<variable name="${name}" [^>]*>`).exec(cellml)![0]
  const value = /initial_value="([^"]+)"/.exec(variable)?.[1]
  return value === undefined ? undefined : Number(value)
}

/** The rate of change of q_S2 at the start. */
const firstRate = (cellml: string): number =>
  Number(simulate(loc, cellml, { start: 0, end: 1, steps: 100, recordedEvery: 100, relativeTolerance: 1e-10, absoluteTolerance: 1e-12 }).rates['q_S2_c']![0])

/** The rate the model has at temperature T. */
const rateAt = (T: number): number => 0.5 * (2 * Math.exp(500 / (R * T)) - 0.2)

describe("a model's value of a domain constant", () => {
  it("writes R, T and RT = R*T, at the template's temperature in a model that gives none", async () => {
    const result = await convert(MODEL)
    expect(result.issues).toEqual([])
    expect(initial(result.cellml!, 'R')).toBe(R)
    expect(initial(result.cellml!, 'T')).toBe(TEMPLATE_T)
    // RT has no value of its own: the equation gives it, the template's old 2578.73058 J/mol
    expect(initial(result.cellml!, 'RT')).toBeUndefined()
    expect(result.cellml!).toMatch(/<ci>RT<\/ci>\s*<apply>\s*<times\/>\s*<ci>R<\/ci>\s*<ci>T<\/ci>/)
    expect(R * TEMPLATE_T).toBeCloseTo(2578.73058, 5)
    expect(firstRate(result.cellml!)).toBeCloseTo(rateAt(TEMPLATE_T), 9)
  })

  it("writes the model's T, and the model runs at its RT", async () => {
    const result = await convert(withConstant(`bgf:varName "T" ; bgf:hasValue "${MODEL_T} K"^^cdt:ucum`))
    expect(result.issues).toEqual([])
    expect(initial(result.cellml!, 'T')).toBe(MODEL_T)
    // the transformer adds 500 J/mol to the forward affinity, a larger factor at the lower temperature
    expect(firstRate(result.cellml!)).toBeCloseTo(rateAt(MODEL_T), 9)
    // the domain's other constants keep the template's values
    expect(initial(result.cellml!, 'R')).toBe(R)
    expect(initial(result.cellml!, 'F')).toBe(96485)
  })

  it('takes a value in other units, and names the domain when asked', async () => {
    const result = await convert(withConstant(`bgf:varName "T" ; bgf:forDomain bgf:Chemical ; bgf:hasValue "0.308 kK"^^cdt:ucum`))
    expect(result.issues).toEqual([])
    expect(initial(result.cellml!, 'T')).toBeCloseTo(MODEL_T, 9)
  })

  it('rescales it with the unit system', async () => {
    const result = await convert(withConstant(`bgf:varName "T" ; bgf:hasValue "${MODEL_T} K"^^cdt:ucum`), { unitSystem: 'cellular' })
    expect(result.errors).toEqual([])
    expect(initial(result.cellml!, 'T')).toBeCloseTo(MODEL_T, 9)
    // the cellular system's amounts are in fmol
    expect(firstRate(result.cellml!) / 1e15).toBeCloseTo(rateAt(MODEL_T), 9)
  })

  it.each([
    ['the fixed gas constant R', `bgf:varName "R" ; bgf:hasValue "8.3 J/(mol.K)"^^cdt:ucum`, "can't give constant R a value: it is a fixed constant of #Chemical"],
    ['RT, which R and T define', `bgf:varName "RT" ; bgf:hasValue "2560.712 J/mol"^^cdt:ucum`, "can't give constant RT a value: #Chemical defines it from R and T; give T instead"],
    ['a constant no domain of the model has', `bgf:varName "kT" ; bgf:hasValue "1 J/mol"^^cdt:ucum`, "constant kT, which isn't a constant of a domain of the model's elements"],
    ['a constant of another domain than the one named', `bgf:varName "T" ; bgf:forDomain bgf:Electrical ; bgf:hasValue "300 K"^^cdt:ucum`, "constant T, which isn't a constant of"],
    ['units that are not the constant\'s', `bgf:varName "T" ; bgf:hasValue "300 J/mol"^^cdt:ucum`, "can't be converted to K"],
    ['a value that is not a number with units', `bgf:varName "T" ; bgf:hasValue "warm"^^cdt:ucum`, 'for constant T of model'],
  ])('reports %s', async (_what, value, message) => {
    const result = await convert(withConstant(value))
    expect(result.ok).toBe(false)
    expect(result.errors.map((issue) => issue.message).join('\n')).toContain(message)
  })

  it('reports two values of one constant', async () => {
    const twice = `${withConstant(`bgf:varName "T" ; bgf:hasValue "300 K"^^cdt:ucum`)}:model bgf:constantValue [ bgf:varName "T" ; bgf:hasValue "310 K"^^cdt:ucum ] .\n`
    const result = await convert(twice)
    expect(result.ok).toBe(false)
    expect(result.errors.map((issue) => issue.message).join('\n')).toContain('gives constant T more than one value')
  })
})
