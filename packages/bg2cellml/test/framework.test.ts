import * as oxigraph from 'oxigraph'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  BGF,
  BondgraphFramework,
  DeclarationError,
  cleanName,
  makeVariable,
  readUnits,
  readValue,
  type Domain,
} from '../src/index.js'
import { CDT, bgf, xsd } from '../src/rdf/namespaces.js'
import {
  bgRdfFramework,
  domainTurtle,
  expectSameUnits,
  frameworkFrom,
  frameworkRuntime,
  messages,
} from './framework-fixtures.js'
import { loadPythonFramework } from './reference.js'

beforeAll(async () => {
  await frameworkRuntime()
})

/** MathML, quoted for a Turtle string, for `left = right` (two names). */
const KEQ = (left: string, right: string): string =>
  `<math xmlns=\\"http://www.w3.org/1998/Math/MathML\\"><apply><eq/><ci>${left}</ci><ci>${right}</ci></apply></math>`

//==============================================================================

describe('BG-RDF domains', () => {
  let framework: BondgraphFramework
  let domain: (name: string) => Domain

  beforeAll(() => {
    framework = bgRdfFramework()
    domain = (name) => framework.domains.get(bgf(name))!
  })

  it('load the four domains with no issues', () => {
    expect(messages(framework)).toEqual([])
    expect([...framework.domains.keys()]).toEqual(['Chemical', 'Electrical', 'Hydraulic', 'Mechanical'].map(bgf))
  })

  it('give Chemical F = 0.96485e5 C/mol, a fixed R, T = 310.15 K and RT = R*T', () => {
    // Sorted by name; Python's order depends on its oxigraph build
    const [F, R, RT, T] = domain('Chemical').constants
    expect([F, R, T]).toEqual([
      { name: 'F', units: 'C/mol', value: { magnitude: 96485, units: 'C/mol' } },
      { name: 'R', units: 'J/(mol.K)', value: { magnitude: 8.314462618, units: 'J/(mol.K)' }, fixed: true },
      { name: 'T', units: 'K', value: { magnitude: 310.15, units: 'K' } },
    ])
    expect(RT).toMatchObject({ name: 'RT', units: 'J/mol' })
    expect(RT!.value).toBeUndefined()
    expect(RT!.definedBy).toEqual({
      type: 'Equal',
      left: { type: 'Identifier', name: 'RT' },
      right: { type: 'Multiply', children: [{ type: 'Identifier', name: 'R' }, { type: 'Identifier', name: 'T' }] },
    })
  })

  // framework.json: the domains as the Python bg2cellml loads them
  it.each(Object.values(loadPythonFramework().domains))('give $name what Python gives it', (python) => {
    const loaded = framework.domains.get(python.iri)!
    expect(loaded).toMatchObject({ iri: python.iri, name: python.name, intrinsicSymbols: python.intrinsicSymbols })
    expect(loaded.label ?? null).toBe(python.label)
    for (const kind of ['flow', 'potential', 'quantity'] as const) {
      expect(loaded[kind], kind).toMatchObject({ name: python[kind].name, type: python[kind].type })
      expectSameUnits(loaded[kind].units, python[kind].units!)
    }
    // The fork's R and T are new; its RT is R*T, which is Python's value
    const constants = [...python.constants].sort((a, b) => a.name.localeCompare(b.name))
    const ours = loaded.constants.filter((c) => c.name !== 'R' && c.name !== 'T')
    expect(ours.map((c) => c.name)).toEqual(constants.map((c) => c.name))
    const valueOf = (name: string): number => loaded.constants.find((c) => c.name === name)!.value!.magnitude
    ours.forEach((constant, index) => {
      const expected = constants[index]!
      expect(constant.type).toBeUndefined()
      expectSameUnits(constant.units, expected.units!)
      if (constant.definedBy === undefined) {
        expect(constant.value!.magnitude).toBe(expected.value!.magnitude)
        expectSameUnits(constant.value!.units!, expected.value!.units!)
      } else {
        expect(constant.name).toBe('RT')
        expect(valueOf('R') * valueOf('T')).toBeCloseTo(expected.value!.magnitude, 5)
      }
    })
  })

  it('cover every domain Python loads, and no others', () => {
    expect([...framework.domains.keys()]).toEqual(Object.keys(loadPythonFramework().domains))
  })

  it('give Hydraulic the same R, T and RT as Chemical', () => {
    const shared = (name: string) => domain(name).constants.filter((c) => c.name !== 'F')
    expect(shared('Hydraulic')).toEqual(shared('Chemical'))
    expect(shared('Hydraulic').map((c) => c.name)).toEqual(['R', 'RT', 'T'])
  })
})

//==============================================================================

describe('domain declarations', () => {
  it('load a domain with a label, constants and cleaned names', () => {
    const framework = frameworkFrom(
      domainTurtle('Test', {
        flow: `bgf:hasFlow [ bgf:varName "v-x" ; bgf:hasUnits "m/s"^^cdt:ucumunit ]`,
        extra: `rdfs:label "Test domain" ; bgf:hasConstant [ bgf:varName "k.1" ; bgf:hasValue "1e-3 mol"^^cdt:ucum ]`,
      }),
    )
    expect(messages(framework)).toEqual([])
    expect(framework.domains.get('https://example.org/test#Test')).toMatchObject({
      name: 'Test',
      label: 'Test domain',
      flow: { name: 'v_x' },
      constants: [{ name: 'k_1', units: 'mol', value: { magnitude: 0.001, units: 'mol' } }],
      intrinsicSymbols: ['v_x', 'u', 'q'],
    })
  })

  it.each([
    [
      'units that are a plain string',
      { quantity: `bgf:hasQuantity [ bgf:varName "q" ; bgf:hasUnits "m" ]` },
      `Units value has unexpected datatype: <${xsd('string')}>`,
    ],
    [
      'units that are not UCUM',
      { quantity: `bgf:hasQuantity [ bgf:varName "q" ; bgf:hasUnits "m^2"^^cdt:ucumunit ]` },
      `Variable q for <https://example.org/test#Bad> has no valid units: Can't read units "m^2": Write the exponent straight after the units, e.g. m2 or s-1`,
    ],
    [
      'arbitrary units',
      { flow: `bgf:hasFlow [ bgf:varName "v" ; bgf:hasUnits "[iU]/s"^^cdt:ucumunit ]` },
      `Variable v for <https://example.org/test#Bad> has no valid units: "[iU]" in "[iU]/s" is an arbitrary units, which can't be related to CellML units`,
    ],
    [
      'a constant that is a plain number',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue 10.0 ]` },
      'Variable K for <https://example.org/test#Bad> has no Units specified',
    ],
    [
      'a constant that is not a number',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue "ten J"^^cdt:ucum ]` },
      `Can't read a number from "ten J"`,
    ],
    [
      'a constant with no units in its cdt:ucum literal',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue "10"^^cdt:ucum ]` },
      `Can't read "10" as a number and its units`,
    ],
    [
      'a constant that is a string',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue "10 J" ]` },
      `Literal value has unexpected datatype: <${xsd('string')}>`,
    ],
    [
      'a constant with neither a value nor a definition',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasUnits "J"^^cdt:ucumunit ]` },
      'Constant K of <https://example.org/test#Bad> needs either a value or an equation defining it (bgf:definedBy), not neither',
    ],
    [
      'a constant with both a value and a definition',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue "1 J"^^cdt:ucum ; bgf:definedBy "${KEQ('K', 'K')}" ]` },
      'Constant K of <https://example.org/test#Bad> needs either a value or an equation defining it (bgf:definedBy), not both',
    ],
    [
      'a constant defined by a name that is not another constant',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasUnits "J"^^cdt:ucumunit ; bgf:definedBy "${KEQ('K', 'x')}" ]` },
      'Constant K of <https://example.org/test#Bad> is defined by x, which must be other constants of the domain',
    ],
    [
      'a constant whose definition is for another name',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasUnits "J"^^cdt:ucumunit ; bgf:definedBy "${KEQ('L', 'M')}" ], [ bgf:varName "M" ; bgf:hasValue "1 J"^^cdt:ucum ]` },
      'Constant K of <https://example.org/test#Bad> must be defined by one equation with K on its left side',
    ],
    [
      'two constants with one name',
      { extra: `bgf:hasConstant [ bgf:varName "K" ; bgf:hasValue "1 J"^^cdt:ucum ], [ bgf:varName "K" ; bgf:hasValue "2 J"^^cdt:ucum ]` },
      'Domain <https://example.org/test#Bad> has more than one constant named K',
    ],
    [
      'no quantity',
      { quantity: `bgf:hasQuantity [ bgf:varName "q" ]` },
      'Domain <https://example.org/test#Bad> needs a flow, a potential and a quantity, each with a bgf:varName and bgf:hasUnits',
    ],
    [
      'two flows',
      { extra: `bgf:hasFlow [ bgf:varName "w" ; bgf:hasUnits "m/s"^^cdt:ucumunit ]` },
      'Domain <https://example.org/test#Bad> has more than one flow, potential, quantity or label',
    ],
  ])('report a domain with %s and leave it out', (_case, parts, message) => {
    const framework = frameworkFrom(domainTurtle('Good'), domainTurtle('Bad', parts))
    expect(messages(framework)).toEqual([message])
    expect(framework.log.issues[0]!.subject).toBe('https://example.org/test#Bad')
    expect([...framework.domains.keys()]).toEqual(['https://example.org/test#Good'])
  })
})

//==============================================================================

describe('literals', () => {
  const { literal, namedNode } = oxigraph
  const ucum = (text: string) => literal(text, namedNode(CDT.ucum))
  const error = (read: () => unknown): string => {
    try {
      read()
    } catch (thrown) {
      if (thrown instanceof DeclarationError) return thrown.message
      throw thrown
    }
    return ''
  }

  it('reads cdt:ucum values', () => {
    expect(readValue(ucum('0.96485e5 C/mol'))).toEqual({ magnitude: 96485, units: 'C/mol' })
    expect(readValue(ucum(' -2.5  mV '))).toEqual({ magnitude: -2.5, units: 'mV' })
    expect(readValue(ucum('.5 s'))).toEqual({ magnitude: 0.5, units: 's' })
  })

  it('reads plain numbers, which Python rejects', () => {
    expect(readValue(literal('10.0', namedNode(xsd('decimal'))))).toEqual({ magnitude: 10 })
    expect(readValue(literal('3', namedNode(xsd('integer'))))).toEqual({ magnitude: 3 })
    expect(readValue(literal('1.5E2', namedNode(xsd('double'))))).toEqual({ magnitude: 150 })
  })

  it('rejects what it can’t read', () => {
    expect(error(() => readValue(ucum('1,5 m')))).toBe(`Can't read a number from "1,5 m"`)
    expect(error(() => readValue(ucum('Infinity m')))).toBe(`Can't read a number from "Infinity m"`)
    expect(error(() => readValue(ucum('1 m s')))).toBe(`Can't read "1 m s" as a number and its units`)
    expect(error(() => readValue(namedNode('https://example.org/x')))).toBe('Literal value has unexpected datatype: NamedNode')
    expect(error(() => readValue(ucum('1 furlong')))).toBe('Value has no valid units: Unknown units "furlong" in "furlong"')
  })

  it('reads cdt:ucumunit units', () => {
    expect(readUnits(literal('mol/s', namedNode(CDT.ucumunit)))).toBe('mol/s')
    expect(error(() => readUnits(literal('mol/s', namedNode(CDT.ucum))))).toBe(`Units value has unexpected datatype: <${CDT.ucum}>`)
  })

  it('gives a variable the units of its value, or a value the units of its variable', () => {
    const units = literal('J', namedNode(CDT.ucumunit))
    expect(makeVariable('https://example.org/x', 'k', { value: ucum('2 mJ') })).toEqual({
      name: 'k',
      units: 'mJ',
      value: { magnitude: 2, units: 'mJ' },
    })
    expect(makeVariable('https://example.org/x', 'k', { units, value: literal('10', namedNode(xsd('integer'))) })).toEqual({
      name: 'k',
      units: 'J',
      value: { magnitude: 10, units: 'J' },
    })
    expect(makeVariable('https://example.org/x', 'k', { units, type: BGF.FlowVariable })).toEqual({
      name: 'k',
      units: 'J',
      type: BGF.FlowVariable,
    })
  })

  it('cleans names as Python does', () => {
    expect(cleanName('a:b-c.d e')).toBe('a_b_c_d_e')
    expect(cleanName('v_1')).toBe('v_1')
  })
})
