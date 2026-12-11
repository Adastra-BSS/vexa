- **A Teams bot reaches the lobby about 5 seconds sooner (#30).** The join no longer waits out a
  timeout for a "Continue on this browser" button and a camera toggle that are not on the page; both
  are still handled when they are there. Measured on a warm node: 25 s to the lobby before, 20 s
  after.
