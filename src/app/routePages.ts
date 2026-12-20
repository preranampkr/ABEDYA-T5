import { lazy } from 'react'

export const AuthPage = lazy(() => import('../pages/AuthPage'))
export const DashboardPage = lazy(() => import('../pages/DashboardPage'))
export const LandingPage = lazy(() => import('../pages/LandingPage'))
export const ModulePage = lazy(() => import('../pages/ModulePage'))
export const NotFoundPage = lazy(() => import('../pages/NotFoundPage'))
export const RoleSelectionPage = lazy(() => import('../pages/RoleSelectionPage'))
export const AdminUsersPage = lazy(() => import('../pages/AdminUsersPage'))
export const AgentsPage = lazy(() => import('../features/agents/AgentsPage'))
// ABHEDYA Companion: a separate application from the Command Centre.
export const CompanionApp = lazy(() => import('../features/companion/CompanionApp'))
export const CompanionSelect = lazy(() => import('../features/companion/CompanionSelect'))
export const CompanionDemo = lazy(() => import('../features/companion/CompanionDemo'))
export const CompanionPublicVictim = lazy(() => import('../features/companion/CompanionPublicVictim'))

// Integrated operations workspace (helpers and administrators).
export const OpsLayout = lazy(() => import('../features/ops/OpsLayout'))
export const CommandCentre = lazy(() => import('../features/ops/pages/CommandCentre'))
export const IncidentWorkspace = lazy(() => import('../features/ops/pages/IncidentWorkspace'))
export const NirikshaOps = lazy(() => import('../features/ops/pages/NirikshaPage'))
export const TatparOps = lazy(() => import('../features/ops/pages/TatparPage'))
export const RakshaOps = lazy(() => import('../features/ops/pages/RakshaPage'))
export const CoordinationOps = lazy(() => import('../features/ops/pages/CoordinationPage'))
export const WhatIfOps = lazy(() => import('../features/ops/pages/WhatIfPage'))
export const EnvironmentOps = lazy(() => import('../features/ops/pages/EnvironmentPage'))
export const SandeshOps = lazy(() => import('../features/ops/pages/SandeshPage'))
export const OrchestratorOps = lazy(() => import('../features/ops/pages/OrchestratorPage'))
export const AdminOps = lazy(() => import('../features/ops/pages/AdminPage'))
