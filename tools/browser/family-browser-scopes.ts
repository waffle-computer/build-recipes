import type { Runtime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  type PreparedReceipt,
  type ProgramPackage,
} from "@waffle-os/runtime/programs"
import {
  runCases,
  withProgramAcceptance,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
  type PostDisposeAcceptanceTask,
  type PythonBrowserNetworkContext,
} from "../acceptance/session.ts"
import type { PythonStdlibDescriptor } from "../payloads/python-descriptor.ts"
import {
  FAMILY,
  type KnownFamily,
  type ReleasePayloadDescriptor,
  type ReleasePayloadRequirement,
} from "../release-schema.ts"

export interface BrowserProgramDescriptor {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly url: string
  readonly bytes: number
  readonly sha256: string
  /** The receipt, with the addresses of its files of copies for `fork`, relative to the page. */
  readonly prepared?: PreparedReceipt & { readonly copies: readonly string[] }
}

export type BrowserHelper = Omit<BrowserProgramDescriptor, "prepared">

export interface BrowserBorrowedStdlibMember {
  readonly path: string
  readonly contentBase64: string
}

export interface BrowserPythonStdlibDescriptor {
  readonly url: string
  readonly descriptor: PythonStdlibDescriptor
  readonly borrowedMember: BrowserBorrowedStdlibMember
}

export interface BrowserPayloadDescriptor {
  readonly name: string
  readonly filename: string
  readonly mountPath: string
  readonly url: string
  readonly descriptor: ReleasePayloadDescriptor
}

export interface BrowserFamilyDescriptor {
  readonly family: KnownFamily
  readonly programs: readonly BrowserProgramDescriptor[]
  readonly helpers: readonly BrowserHelper[]
  readonly pythonStdlib?: BrowserPythonStdlibDescriptor
  readonly payloads?: readonly BrowserPayloadDescriptor[]
  readonly requires?: readonly ReleasePayloadRequirement[]
}

export interface BrowserQualificationManifest {
  readonly families: readonly BrowserFamilyDescriptor[]
}

export interface AcceptanceScopePlan {
  readonly shared: readonly BrowserFamilyDescriptor[]
  readonly isolated: readonly BrowserFamilyDescriptor[]
}

export interface AcceptanceCaseGroup {
  readonly families: readonly KnownFamily[]
  readonly run: (cases: readonly FamilyAcceptanceCase[]) => Promise<readonly string[]>
}

export interface PythonScopeHooks {
  readonly network?: PythonBrowserNetworkContext
  readonly wrapProgramLoader: (loadDirect: () => Promise<Uint8Array>) => () => Promise<Uint8Array>
  readonly beforeCases: (session: FamilyAcceptanceSession) => Promise<void>
  readonly afterCases: (observedAssetPaths: readonly string[]) => void
  readonly verifyDisposal: (runtime: Runtime) => Promise<void>
  readonly dispose: () => Promise<void>
}

export interface ExecuteBrowserManifestOptions {
  readonly manifest: BrowserQualificationManifest
  readonly cases: readonly FamilyAcceptanceCase[]
  readonly createRuntime: () => Runtime
  readonly fetchWasm: (program: BrowserHelper) => Promise<Uint8Array>
  readonly observedAssetPaths: readonly string[]
  readonly setupPython?: (
    runtime: Runtime,
    stdlib: BrowserPythonStdlibDescriptor,
  ) => Promise<PythonScopeHooks>
  readonly hydratePayloads?: (
    runtime: Runtime,
    payloads: readonly BrowserPayloadDescriptor[],
  ) => Promise<void>
}

export interface BrowserManifestExecutionResult {
  readonly completed: readonly string[]
  readonly fetchedPrograms: readonly string[]
  readonly runtimeCount: number
  readonly disposed: boolean
}

export function partitionBrowserFamilies(
  families: readonly BrowserFamilyDescriptor[],
): AcceptanceScopePlan {
  const shared: BrowserFamilyDescriptor[] = []
  const isolated: BrowserFamilyDescriptor[] = []
  for (const descriptor of families) {
    if (descriptor.helpers.length > 0 || (descriptor.requires?.length ?? 0) > 0) {
      isolated.push(descriptor)
    } else {
      shared.push(descriptor)
    }
  }
  return { shared, isolated }
}

function registerGroupFamilies(group: AcceptanceCaseGroup, assigned: Set<KnownFamily>): void {
  for (const family of group.families) {
    if (assigned.has(family)) {
      throw new Error(`Family ${family} was assigned to multiple acceptance runtime groups`)
    }
    assigned.add(family)
  }
}

function validateGroupMembership(
  cases: readonly FamilyAcceptanceCase[],
  groups: readonly AcceptanceCaseGroup[],
): void {
  const assigned = new Set<KnownFamily>()
  for (const group of groups) {
    registerGroupFamilies(group, assigned)
  }
  for (const acceptanceCase of cases) {
    if (!assigned.has(acceptanceCase.family)) {
      throw new Error(
        `Acceptance case "${acceptanceCase.name}" (${acceptanceCase.family}) has no runtime group`,
      )
    }
  }
}

async function runSingleGroup(
  group: AcceptanceCaseGroup,
  groupCases: readonly FamilyAcceptanceCase[],
): Promise<{ readonly completed: readonly string[]; readonly error?: unknown }> {
  try {
    return { completed: await group.run(groupCases) }
  } catch (error) {
    return { completed: [], error }
  }
}

export async function runOrderedAcceptanceGroups(
  cases: readonly FamilyAcceptanceCase[],
  groups: readonly AcceptanceCaseGroup[],
): Promise<string[]> {
  validateGroupMembership(cases, groups)
  const completedNames = new Set<string>()
  const errors: unknown[] = []
  for (const group of groups) {
    const allowed = new Set<KnownFamily>(group.families)
    const groupCases = cases.filter((entry) => allowed.has(entry.family))
    if (groupCases.length === 0) continue
    const outcome = await runSingleGroup(group, groupCases)
    if (outcome.error !== undefined) {
      errors.push(outcome.error)
      continue
    }
    for (const caseName of outcome.completed) {
      completedNames.add(caseName)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    throw new AggregateError(errors, `Multiple acceptance runtime groups failed (${errors.length})`)
  }
  const ordered: string[] = []
  for (const acceptanceCase of cases) {
    if (!completedNames.has(acceptanceCase.name)) {
      throw new Error(`Acceptance case did not complete: ${acceptanceCase.name}`)
    }
    ordered.push(acceptanceCase.name)
  }
  return ordered
}

export function resolveBrowserFamilyPayloads(
  allFamilies: readonly BrowserFamilyDescriptor[],
  descriptor: BrowserFamilyDescriptor,
): readonly BrowserPayloadDescriptor[] {
  const byFamily = new Map(allFamilies.map((entry) => [entry.family, entry]))
  const resolved: BrowserPayloadDescriptor[] = []
  const seen = new Set<string>()
  const addPayload = (owner: KnownFamily, payload: BrowserPayloadDescriptor) => {
    const key = `${owner}/${payload.name}`
    if (seen.has(key)) return
    seen.add(key)
    resolved.push(payload)
  }
  for (const payload of descriptor.payloads ?? []) {
    addPayload(descriptor.family, payload)
  }
  for (const requirement of descriptor.requires ?? []) {
    const owner = byFamily.get(requirement.family)
    if (!owner) {
      throw new Error(
        `Family "${descriptor.family}" requires payload "${requirement.family}/${requirement.payload}", but "${requirement.family}" is missing from browser manifest`,
      )
    }
    const payload = (owner.payloads ?? []).find((entry) => entry.name === requirement.payload)
    if (!payload) {
      throw new Error(
        `Family "${descriptor.family}" requires payload "${requirement.family}/${requirement.payload}", which "${requirement.family}" does not declare`,
      )
    }
    addPayload(owner.family, payload)
  }
  return resolved
}

function withAbsoluteCopies(
  prepared: NonNullable<BrowserProgramDescriptor["prepared"]>,
): NonNullable<BrowserProgramDescriptor["prepared"]> {
  const copies = prepared.copies.map((address) => new URL(address, location.href).href)
  return { ...prepared, copies }
}

function buildProgramEntry(
  family: KnownFamily,
  program: BrowserProgramDescriptor,
  fetchedIds: string[],
  fetchWasm: (program: BrowserHelper) => Promise<Uint8Array>,
  pythonHooks: PythonScopeHooks | undefined,
  ensurePayloads: (() => Promise<void>) | undefined,
) {
  let cached: Promise<Uint8Array> | undefined
  const loadDirect = () => {
    if (cached) return cached
    fetchedIds.push(program.id)
    cached = fetchWasm(program)
    return cached
  }
  let source: () => Promise<Uint8Array> = loadDirect
  if (family === FAMILY.PYTHON && pythonHooks) {
    source = pythonHooks.wrapProgramLoader(loadDirect)
  } else if (ensurePayloads) {
    source = async () => {
      const [bytes] = await Promise.all([loadDirect(), ensurePayloads()])
      return bytes
    }
  }
  return {
    path: program.path,
    aliases: Array.from(program.aliases),
    ...(program.prepared ? { prepared: withAbsoluteCopies(program.prepared) } : {}),
    source,
  }
}

function createFamilyPayloadLoader(
  allFamilies: readonly BrowserFamilyDescriptor[],
  descriptor: BrowserFamilyDescriptor,
  runtime: Runtime,
  hydratePayloads: ExecuteBrowserManifestOptions["hydratePayloads"],
): (() => Promise<void>) | undefined {
  if (!hydratePayloads || descriptor.family === FAMILY.PYTHON) return undefined
  const resolved = resolveBrowserFamilyPayloads(allFamilies, descriptor)
  if (resolved.length === 0) return undefined
  let familyLoaded: Promise<void> | undefined
  return () => {
    if (familyLoaded) return familyLoaded
    familyLoaded = hydratePayloads(runtime, resolved).catch((error) => {
      familyLoaded = undefined
      throw error
    })
    return familyLoaded
  }
}

function buildScopePackages(
  allFamilies: readonly BrowserFamilyDescriptor[],
  families: readonly BrowserFamilyDescriptor[],
  includeHelpers: boolean,
  fetchedIds: string[],
  fetchWasm: (program: BrowserHelper) => Promise<Uint8Array>,
  pythonHooks: PythonScopeHooks | undefined,
  runtime: Runtime,
  hydratePayloads: ExecuteBrowserManifestOptions["hydratePayloads"],
): ProgramPackage[] {
  const packages: ProgramPackage[] = families.map((descriptor) => {
    const ensurePayloads = createFamilyPayloadLoader(
      allFamilies,
      descriptor,
      runtime,
      hydratePayloads,
    )
    return defineProgramPackage({
      name: descriptor.family,
      programs: descriptor.programs.map((program) =>
        buildProgramEntry(
          descriptor.family,
          program,
          fetchedIds,
          fetchWasm,
          pythonHooks,
          ensurePayloads,
        ),
      ),
    })
  })
  if (!includeHelpers) return packages
  for (const descriptor of families) {
    if (descriptor.helpers.length === 0) continue
    packages.push(
      defineProgramPackage({
        name: `${descriptor.family}-fixtures`,
        programs: descriptor.helpers.map((helper) => ({
          path: helper.path,
          aliases: Array.from(helper.aliases),
          source: () => fetchWasm(helper),
        })),
      }),
    )
  }
  return packages
}

function assertZeroUpfrontFetches(
  fetchedIds: readonly string[],
  fetchedBefore: number,
  observedAssetPaths: readonly string[],
  observedBefore: number,
): void {
  const newPrograms = fetchedIds.slice(fetchedBefore)
  const newUrls = observedAssetPaths.slice(observedBefore)
  if (newPrograms.length === 0 && newUrls.length === 0) return
  throw new Error(
    `Lazy program install unexpectedly fetched assets: programs=${newPrograms.join(",")} urls=${newUrls.join(",")}`,
  )
}

async function runScopeInRuntime(params: {
  readonly scopeFamilies: readonly BrowserFamilyDescriptor[]
  readonly includeHelpers: boolean
  readonly groupCases: readonly FamilyAcceptanceCase[]
  readonly options: ExecuteBrowserManifestOptions
  readonly fetchedIds: string[]
  readonly createdRuntimes: Runtime[]
}): Promise<readonly string[]> {
  const { scopeFamilies, includeHelpers, groupCases, options, fetchedIds, createdRuntimes } = params
  const runtime = options.createRuntime()
  createdRuntimes.push(runtime)
  const postDisposeTasks: PostDisposeAcceptanceTask[] = []
  let pythonHooks: PythonScopeHooks | undefined
  let completed: readonly string[]
  try {
    const pythonDescriptor = scopeFamilies.find(
      (entry) => entry.family === FAMILY.PYTHON && entry.pythonStdlib !== undefined,
    )
    if (pythonDescriptor?.pythonStdlib && options.setupPython) {
      pythonHooks = await options.setupPython(runtime, pythonDescriptor.pythonStdlib)
    }
    const packages = buildScopePackages(
      options.manifest.families,
      scopeFamilies,
      includeHelpers,
      fetchedIds,
      options.fetchWasm,
      pythonHooks,
      runtime,
      options.hydratePayloads,
    )
    const fetchedBefore = fetchedIds.length
    const observedBefore = options.observedAssetPaths.length
    completed = await withProgramAcceptance(
      {
        runtime,
        packages,
        scheduleAfterRuntimeDispose: (task) => {
          postDisposeTasks.push(task)
        },
        ...(pythonHooks?.network ? { pythonNetwork: pythonHooks.network } : {}),
      },
      async (session) => {
        assertZeroUpfrontFetches(
          fetchedIds,
          fetchedBefore,
          options.observedAssetPaths,
          observedBefore,
        )
        if (pythonHooks) await pythonHooks.beforeCases(session)
        const finished = await runCases(session, groupCases)
        pythonHooks?.afterCases(options.observedAssetPaths.slice(observedBefore))
        return finished
      },
    )
    if (pythonHooks) await pythonHooks.verifyDisposal(runtime)
  } finally {
    await pythonHooks?.dispose().catch(() => {})
    await runtime.dispose()
  }
  const createTrackedRuntime = (): Runtime => {
    const next = options.createRuntime()
    createdRuntimes.push(next)
    return next
  }
  for (const task of postDisposeTasks) {
    await task(createTrackedRuntime)
  }
  return completed
}

export async function executeBrowserQualificationManifest(
  options: ExecuteBrowserManifestOptions,
): Promise<BrowserManifestExecutionResult> {
  const plan = partitionBrowserFamilies(options.manifest.families)
  const fetchedIds: string[] = []
  const createdRuntimes: Runtime[] = []
  const groups: AcceptanceCaseGroup[] = []

  if (plan.shared.length > 0) {
    // A shared case can need a program like Git, whose own tests install a private /bin/sh.
    const families = plan.shared.map((entry) => entry.family)
    const sharedCases = options.cases.filter((entry) => families.includes(entry.family))
    const needed = new Set<KnownFamily>(sharedCases.flatMap((entry) => entry.needs ?? []))
    const programs = plan.isolated.filter((entry) => needed.has(entry.family))
    groups.push({
      families,
      run: (groupCases) =>
        runScopeInRuntime({
          scopeFamilies: plan.shared.concat(programs),
          includeHelpers: false,
          groupCases,
          options,
          fetchedIds,
          createdRuntimes,
        }),
    })
  }
  for (const isolatedFamily of plan.isolated) {
    groups.push({
      families: [isolatedFamily.family],
      run: (groupCases) =>
        runScopeInRuntime({
          scopeFamilies: [isolatedFamily],
          includeHelpers: true,
          groupCases,
          options,
          fetchedIds,
          createdRuntimes,
        }),
    })
  }

  const completed = await runOrderedAcceptanceGroups(options.cases, groups)
  return {
    completed,
    fetchedPrograms: fetchedIds,
    runtimeCount: createdRuntimes.length,
    disposed: createdRuntimes.length > 0 && createdRuntimes.every((rt) => rt.disposed),
  }
}
