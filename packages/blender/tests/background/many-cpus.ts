// Node preloads this fixture in the process owner and all of its Workers.
const HOST_CPUS = 64
Object.defineProperty(navigator, "hardwareConcurrency", { value: HOST_CPUS })
