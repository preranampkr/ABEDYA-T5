import { createBrowserRouter } from 'react-router-dom'
import RequireRole from '../components/RequireRole'
import {
  AdminOps,
  AdminUsersPage,
  CommandCentre,
  IncidentWorkspace,
  NirikshaOps,
  OpsLayout,
  OrchestratorOps,
  RakshaOps,
  SandeshOps,
  TatparOps,
  AgentsPage,
  AuthPage,
  CompanionApp,
  CompanionDemo,
  CompanionSelect,
  DashboardPage,
  LandingPage,
  ModulePage,
  NotFoundPage,
  RoleSelectionPage,
} from './routePages'

export const router = createBrowserRouter([
  {
    path: '/',
    element: <LandingPage />,
  },
  { path: '/roles', element: <RoleSelectionPage /> },
  { path: '/victim/login', element: <AuthPage role="victim" mode="login" /> },
  { path: '/victim/signup', element: <AuthPage role="victim" mode="signup" /> },
  { path: '/victim/password-reset', element: <AuthPage role="victim" mode="password-reset" /> },
  { path: '/helper/login', element: <AuthPage role="helper" mode="login" /> },
  { path: '/helper/signup', element: <AuthPage role="helper" mode="signup" /> },
  { path: '/helper/password-reset', element: <AuthPage role="helper" mode="password-reset" /> },
  { path: '/auth/update-password', element: <AuthPage role="victim" mode="update-password" /> },
  { path: '/victim/dashboard', element: <RequireRole role="victim"><DashboardPage role="victim" /></RequireRole> },
  { path: '/helper/dashboard', element: <RequireRole role="helper"><DashboardPage role="helper" /></RequireRole> },
  { path: '/victim/drishti', element: <RequireRole role="victim"><ModulePage role="victim" moduleId="drishti" /></RequireRole> },
  { path: '/victim/sanket', element: <RequireRole role="victim"><ModulePage role="victim" moduleId="sanket" /></RequireRole> },
  { path: '/victim/punarjeev', element: <RequireRole role="victim"><ModulePage role="victim" moduleId="punarjeev" /></RequireRole> },
  { path: '/helper/drishti', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="drishti" /></RequireRole> },
  { path: '/helper/sanket', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="sanket" /></RequireRole> },
  { path: '/helper/medha', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="medha" /></RequireRole> },
  { path: '/helper/sena', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="sena" /></RequireRole> },
  { path: '/helper/agents', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="agents" /></RequireRole> },
  { path: '/helper/punarjeev', element: <RequireRole role="helper"><ModulePage role="helper" moduleId="punarjeev" /></RequireRole> },
  { path: '/admin/users', element: <RequireRole role="admin"><AdminUsersPage /></RequireRole> },
  // Admins cannot open /helper/* routes, so the orchestrator's admin controls live here.
  { path: '/admin/agents', element: <RequireRole role="admin"><AgentsPage /></RequireRole> },
  // ABHEDYA Companion: a separate application from the Command Centre, with its own
  // navigation. /companion, /companion/victim and /companion/responder are public
  // demos on simulated data held in the browser (no sign-in, no network access to
  // ABHEDYA records). /companion/live is the signed-in companion on the real API;
  // its mode follows the account's role and the API enforces the same split.
  { path: '/companion', element: <CompanionSelect /> },
  { path: '/companion/victim', element: <CompanionDemo mode="victim" /> },
  { path: '/companion/responder', element: <CompanionDemo mode="responder" /> },
  { path: '/companion/live', element: <RequireRole role={['victim', 'helper', 'admin']}><CompanionApp /></RequireRole> },
  {
    // Integrated operations workspace. Helpers and administrators only; every page
    // reads through RLS and staff-only RPCs, and writes through authorised paths.
    path: '/ops',
    element: <RequireRole role={['helper', 'admin']}><OpsLayout /></RequireRole>,
    children: [
      { index: true, element: <CommandCentre /> },
      { path: 'incidents/:id', element: <IncidentWorkspace /> },
      { path: 'niriksha', element: <NirikshaOps /> },
      { path: 'tatpar', element: <TatparOps /> },
      { path: 'raksha', element: <RakshaOps /> },
      { path: 'sandesh', element: <SandeshOps /> },
      { path: 'orchestrator', element: <OrchestratorOps /> },
      { path: 'admin', element: <AdminOps /> },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
])