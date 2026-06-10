# React

Modern React development best practices.

## Components
- Use function components with hooks, never class components
- One component per file, named export
- Use TypeScript interfaces for props, suffix with `Props`
- Keep components small — extract pieces into sub-components

## Hooks
- Use `useState` for local state, `useReducer` for complex state
- Use `useEffect` with proper dependency arrays (no `[]` abuse)
- Custom hooks extract reusable logic: `useAuth`, `useLocalStorage`, etc.
- Follow rules of hooks: only call at top level, only in React functions

## State Management
- Local state: `useState`/`useReducer` — keep state close to where it's used
- Shared state: React Context for simple cases, Zustand for complex global state
- Server state: TanStack React Query (useQuery/useMutation)
- Avoid prop drilling — compose components or use context

## Performance
- `React.memo` only for components that re-render often with same props
- `useMemo`/`useCallback` only when the computation is expensive or the reference matters
- Lazy load routes with `React.lazy` + `Suspense`

## Styling
- Use Tailwind CSS for utility-first styling
- CSS Modules for component-scoped styles
- Avoid inline styles except for dynamic values

## Testing
- Vitest + React Testing Library
- Test behavior, not implementation
- Use `@testing-library/user-event` for user interactions
