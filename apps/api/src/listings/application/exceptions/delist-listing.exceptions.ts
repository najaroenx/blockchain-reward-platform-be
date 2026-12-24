export class ListingNotActiveException extends Error {
  constructor(message = 'Only an ACTIVE listing can be delisted.') {
    super(message);
  }
}

export class ListingBusyException extends Error {
  constructor(
    message = 'Another operation is already in flight for this listing.',
  ) {
    super(message);
  }
}
