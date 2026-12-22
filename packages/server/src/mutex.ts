/** Serializes async critical sections, so one writer at a time touches a file. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve()

  run<A>(task: () => Promise<A>): Promise<A> {
    const result = this.tail.then(task, task)
    this.tail = result.catch(() => undefined)
    return result
  }
}

/** One {@link Mutex} per key, for example one per session log. */
export class KeyedMutex {
  private readonly locks = new Map<string, Mutex>()

  run<A>(key: string, task: () => Promise<A>): Promise<A> {
    let lock = this.locks.get(key)
    if (lock === undefined) {
      lock = new Mutex()
      this.locks.set(key, lock)
    }
    return lock.run(task)
  }
}
