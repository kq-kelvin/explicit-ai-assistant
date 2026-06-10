# Testing

General testing best practices for this project.

## Principles
- Test behavior, not implementation
- Write tests before or alongside code (TDD preferred)
- One assertion per test when possible
- Descriptive test names: "should X when Y"

## Structure
- Place tests next to source files: `component.ts` → `component.test.ts`
- Use `describe` blocks to group related tests
- Use `it` or `test` for individual test cases
- Avoid nested `describe` beyond 2 levels

## Mocks
- Mock at the boundary (network, file system, timers)
- Prefer dependency injection over module mocks
- Use `vi.fn()` for simple mocks, `vi.spyOn()` for existing functions
- Reset mocks in `beforeEach` or `afterEach`

## Coverage
- Aim for 80%+ coverage on new code
- Focus on critical paths: error handling, edge cases, user flows
- Don't chase 100% — test what matters

## What to Test
- User interactions (click, submit, navigate)
- Loading, empty, error, and success states
- Edge cases (empty arrays, null values, boundary conditions)
- Accessibility (keyboard navigation, aria attributes)
