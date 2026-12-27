/** Something that is expected to pass on a later try: an indexer behind, a transaction that did not land, a seam between two endpoints' branches. */
export class Transient extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Transient';
  }
}
