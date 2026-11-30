import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Text } from 'react-native';
import { useRouter } from 'expo-router';
import {
  isValidProjectNumber,
  type ClientOption,
  type ProjectDto,
  type ProjectManagerDto,
} from '@gct/shared';
import {
  ApiError,
  apiClientOptions,
  apiCreateProject,
  apiCreateSite,
  apiGetProject,
  apiProjectManagers,
  apiSearchProjects,
} from '../../src/api/client';
import { useNewFlow } from '../../src/new/NewFlowContext';
import {
  ErrorText,
  Notice,
  PrimaryButton,
  ScreenScroll,
  SecondaryButton,
  styles,
} from '../../src/ui/components';
import { Combobox, ProjectNumberField, Select } from '../../src/ui/controls';

/**
 * New batch — one form for a new job and an existing one.
 *
 * It used to be two doors ("Create new site" and "Edit existing site") that the person
 * had to choose between before typing anything. Now they type the project number, and
 * the form works out which it is: a number already on record fills in the project
 * manager and the client and offers that client's sites; a new number asks for them.
 *
 * The two boxes below the manager are the CLIENT (McCains) and the SITE (Durban) — the
 * second scoped to whichever client the first names. The API still calls them
 * `clientName` and `location`.
 */
export default function NewBatch() {
  const router = useRouter();
  const { reset, setTarget } = useNewFlow();
  // A fresh start each time New is opened: a half-entered batch from last time must
  // not reappear in someone else's line items.
  useEffect(() => {
    reset();
  }, [reset]);

  const [projectNumber, setProjectNumber] = useState('');
  const [existing, setExisting] = useState<ProjectDto | null>(null);
  const [checking, setChecking] = useState(false);

  const [managers, setManagers] = useState<ProjectManagerDto[]>([]);
  const [projectManagerId, setProjectManagerId] = useState<string | null>(null);
  const [directory, setDirectory] = useState<ClientOption[]>([]);
  const [clientName, setClientName] = useState('');
  const [site, setSite] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void Promise.allSettled([apiProjectManagers(), apiClientOptions()]).then(([pm, dir]) => {
      if (pm.status === 'fulfilled') setManagers(pm.value.projectManagers);
      else setError('Could not load the project managers. Check your connection.');
      // The directory is a convenience — free entry still works without it.
      if (dir.status === 'fulfilled') setDirectory(dir.value.clients);
    });
  }, []);

  // Is this number already a project? Asked once the number is complete, and the
  // answer fills in everything the project already knows. Depends on the number only:
  // re-running on its own answer would cancel the request that produced it.
  const lookedUp = useRef<string | null>(null);
  const filledFrom = useRef<ProjectDto | null>(null);
  useEffect(() => {
    if (!isValidProjectNumber(projectNumber)) {
      lookedUp.current = null;
      setChecking(false);
      setExisting(null);
      if (filledFrom.current) {
        // What the old project filled in is not this number's to keep.
        filledFrom.current = null;
        setClientName('');
        setSite('');
      }
      return;
    }
    if (lookedUp.current === projectNumber) return;
    lookedUp.current = projectNumber;
    let live = true;
    setChecking(true);
    void (async () => {
      try {
        const { projects } = await apiSearchProjects(projectNumber);
        const match = projects.find((p) => p.projectNumber === projectNumber);
        if (!live) return;
        if (!match) {
          setExisting(null);
          return;
        }
        const { project } = await apiGetProject(match.id);
        if (!live) return;
        filledFrom.current = project;
        setExisting(project);
        setProjectManagerId(project.projectManager.id);
        setClientName(project.clientName);
        // One site: nothing to choose. More: the choice is theirs.
        setSite(project.sites.length === 1 ? project.sites[0]!.location : '');
      } catch {
        // Offline or a hiccup: the form still works as a new project, and the server
        // answers 409 if the number turns out to be taken.
        if (live) setExisting(null);
      } finally {
        if (live) setChecking(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [projectNumber]);

  const selectedManager = managers.find((m) => m.id === projectManagerId) ?? null;

  /** The directory entry the Client box names, if it names a known one. */
  const pickedClient = existing
    ? (directory.find((c) => c.id === existing.clientId) ?? null)
    : (directory.find((c) => c.name.trim().toLowerCase() === clientName.trim().toLowerCase()) ??
      null);
  const siteOptions = existing
    ? existing.sites.map((s) => s.location)
    : (pickedClient?.sites ?? []).map((s) => s.location);

  const ready =
    isValidProjectNumber(projectNumber) &&
    !checking &&
    !!projectManagerId &&
    clientName.trim().length > 0 &&
    site.trim().length > 0;

  const submit = async () => {
    setSubmitted(true);
    if (!ready || !projectManagerId) return;
    setBusy(true);
    setError(null);
    try {
      if (existing) {
        // An existing site is matched case-insensitively; a new one is added to the
        // client. Either way the answer is the site's id.
        const known = existing.sites.find(
          (s) => s.location.trim().toLowerCase() === site.trim().toLowerCase(),
        );
        const siteId = known
          ? known.id
          : (await apiCreateSite(existing.id, { location: site.trim() })).site.id;
        setTarget({
          projectId: existing.id,
          siteId,
          projectNumber: existing.projectNumber,
          siteName: existing.clientName,
          projectManagerId:
            projectManagerId !== existing.projectManager.id ? projectManagerId : null,
        });
      } else {
        // Sent as text, not ids: picking McCains and typing a new client both work.
        // The server matches an existing client case-insensitively.
        const { project, siteId } = await apiCreateProject({
          projectNumber,
          projectManagerId,
          clientName: clientName.trim(),
          location: site.trim(),
        });
        setTarget({
          projectId: project.id,
          siteId,
          projectNumber: project.projectNumber,
          siteName: project.clientName,
          projectManagerId: null,
        });
      }
      router.push('/new/line-items');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setError('That project number is already in use.');
      } else if (e instanceof ApiError) {
        setError(e.message);
      } else {
        setError('Could not reach the server.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScreenScroll>
        <Text style={styles.hint}>
          Type the project number. If the project is already on record, the rest fills itself in.
        </Text>

        <ProjectNumberField
          value={projectNumber}
          onChangeText={setProjectNumber}
          editable={!busy}
          showErrorNow={submitted}
        />
        {checking ? <Text style={styles.hint}>Checking the project number…</Text> : null}
        {existing ? (
          <Notice tone="neutral" title={`Existing project · ${existing.clientName}`}>
            {`Adding a batch to ${existing.projectNumber}. ${existing.sites.length} site(s) on record.`}
          </Notice>
        ) : null}

        <Select
          label="Project manager"
          placeholder={managers.length === 0 ? 'Loading managers...' : 'Choose a project manager'}
          options={managers.map((m) => ({ value: m.id, label: m.name, hint: m.email }))}
          value={projectManagerId}
          onChange={setProjectManagerId}
          disabled={busy}
          footer={
            selectedManager ? (
              <Text style={styles.hint}>Emails go to {selectedManager.email}</Text>
            ) : null
          }
        />

        <Combobox
          label="Client"
          value={clientName}
          onChangeText={setClientName}
          placeholder="Start typing, or pick from the list"
          options={directory.map((c) => ({
            value: c.name,
            label: c.name,
            hint: c.sites.length === 0 ? 'No sites yet' : c.sites.map((s) => s.location).join(', '),
          }))}
          onPick={(option) => {
            if (!option) return;
            const match = directory.find((c) => c.name === option.label);
            if (match?.sites.length === 1 && !site.trim()) setSite(match.sites[0]!.location);
          }}
          // A project belongs to its client; an existing one cannot change hands here.
          editable={!busy && !existing}
          emptyHint="No clients on record yet — type this one's name."
        />

        <Combobox
          label="Site"
          value={site}
          onChangeText={setSite}
          placeholder={
            existing || pickedClient
              ? 'Start typing, or pick from the list'
              : 'Name the client first'
          }
          options={siteOptions.map((location) => ({ value: location, label: location }))}
          editable={!busy}
          emptyHint={
            existing || pickedClient
              ? `${existing?.clientName ?? pickedClient?.name} has no sites yet — type this one.`
              : 'A new client. Type where they take delivery.'
          }
        />

        <ErrorText>{error}</ErrorText>
        <PrimaryButton
          title="Continue"
          onPress={() => void submit()}
          disabled={!ready}
          busy={busy}
        />

        <SecondaryButton
          title="Find a batch already booked in"
          onPress={() => router.push('/history')}
        />
      </ScreenScroll>
    </KeyboardAvoidingView>
  );
}
