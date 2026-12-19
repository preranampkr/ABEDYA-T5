import { lazy } from 'react'

export const AuthPage = lazy(() => import('../pages/AuthPage'))
export const DashboardPage = lazy(() => import('../pages/DashboardPage'))
export const LandingPage = lazy(() => import('../pages/LandingPage'))
export const ModulePage = lazy(() => import('../pages/ModulePage'))
export const NotFoundPage = lazy(() => import('../pages/NotFoundPage'))
export const RoleSelectionPage = lazy(() => import('../pages/RoleSelectionPage'))
export const AdminUsersPage = lazy(() => import('../pages/AdminUsersPage'))
export const AgentsPage = lazy(() => import('../features/agents/AgentsPage'))
