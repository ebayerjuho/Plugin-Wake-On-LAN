import { useMemo, useState } from "react";
import { Power } from "lucide-react";
import { useHosts, useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  FormFooter,
  InlineView,
  NumberField,
  SecretField,
  SectionCard,
  SelectField,
  TextAreaField,
  TextField,
} from "@termix-ssh/plugin-sdk/ui";
import { addDevice, errorMessage, saveDevice, getDevice } from "./api";
import { reloadDevices, useDevices } from "./status-store";
import { MEROSS_API_URLS } from "../shared/types";

const NEW = "new";
const SERVER = "server";

/**
 * Turns Power on for a host Termix already has, or makes a new one. A machine
 * that is already a host never needs a second entry for its LAN address.
 */
export function AddDeviceForm({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { hosts } = useHosts();
  const { devices } = useDevices();
  const [picked, setPicked] = useState(NEW);
  const [name, setName] = useState("");
  const [ip, setIp] = useState("");
  const [mac, setMac] = useState("");
  const [relay, setRelay] = useState(SERVER);
  const [provider, setProvider] = useState<"host" | "gcp" | "meross">("host");
  const [project, setProject] = useState("");
  const [zone, setZone] = useState("");
  const [instance, setInstance] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [channel, setChannel] = useState(0);
  const [apiUrl, setApiUrl] = useState("https://iotx-eu.meross.com");
  const [credentials, setCredentials] = useState("");
  const [merossEmail, setMerossEmail] = useState("");
  const [merossPassword, setMerossPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const free = useMemo(() => {
    const taken = new Set(devices.map((device) => device.hostId));
    return hosts.filter((host) => !taken.has(Number(host.id)));
  }, [hosts, devices]);

  const relays = hosts
    .filter((host) => host.enableSsh !== false)
    .map((host) => ({ value: String(host.id), label: host.name || host.ip }));
  const relayId = relay === SERVER ? null : Number(relay);

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      if (picked === NEW) {
        await addDevice({
          name,
          ip,
          mac,
          relayId,
          provider,
          providerProject: project,
          providerZone: zone,
          providerInstance: instance,
          providerDeviceId: deviceId,
          providerEmail: merossEmail,
          providerChannel: channel,
          providerApiUrl: apiUrl,
          providerCredentials:
            provider === "gcp"
              ? credentials
              : provider === "meross"
                ? JSON.stringify({
                    email: merossEmail,
                    password: merossPassword,
                  })
                : undefined,
        });
      } else {
        const hostId = Number(picked);
        const detail = await getDevice(hostId);
        await saveDevice(hostId, {
          ...detail.config,
          lanIp: ip.trim() || detail.config.lanIp,
          wakeFrom: relayId,
          macAddress: mac.trim(),
          broadcastAddress: detail.broadcastAddress,
        });
      }
      await reloadDevices();
      onClose();
    } catch (e) {
      setError(errorMessage(e, t("device.saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <InlineView
      stacked
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("add.title")}
      icon={<Power className="size-4" />}
      footer={
        <FormFooter
          onCancel={onClose}
          onSave={() => void save()}
          saving={saving}
          dirty
          status={
            error ? (
              <span className="text-destructive">{error}</span>
            ) : undefined
          }
        />
      }
    >
      <>
        <SectionCard
          title={t("device.general")}
          icon={<Power className="size-3.5" />}
        >
          <div className="flex flex-col gap-3 py-3">
            <SelectField<string>
              label={t("add.provider")}
              value={provider}
              onChange={(value) => {
                const selected = value as typeof provider;
                setProvider(selected);
                if (selected !== "host") setPicked(NEW);
              }}
              options={[
                { value: "host", label: t("add.hostProvider") },
                { value: "gcp", label: t("add.gcpProvider") },
                { value: "meross", label: t("add.merossProvider") },
              ]}
            />
            {provider !== "host" && (
              <TextField
                label={t("device.name")}
                value={name}
                onChange={setName}
              />
            )}
            {provider === "host" && (
              <>
                <SelectField<string>
                  label={t("add.host")}
                  value={picked}
                  onChange={setPicked}
                  options={[
                    { value: NEW, label: t("add.newHost") },
                    ...free.map((host) => ({
                      value: String(host.id),
                      label: host.name || host.ip,
                    })),
                  ]}
                  hint={t("add.hostHint")}
                />
                {picked === NEW && (
                  <>
                    <TextField
                      label={t("device.name")}
                      value={name}
                      onChange={setName}
                    />
                    <TextField
                      label={t("device.lanIp")}
                      value={ip}
                      onChange={setIp}
                      placeholder="192.168.1.2"
                      hint={t("device.lanIpHint")}
                      mono
                    />
                    <TextField
                      label={t("device.mac")}
                      value={mac}
                      onChange={setMac}
                      placeholder="AA:BB:CC:DD:EE:FF"
                      mono
                    />
                    <SelectField<string>
                      label={t("device.wakeFrom")}
                      value={relay}
                      onChange={setRelay}
                      options={[
                        { value: SERVER, label: t("device.fromServer") },
                        ...relays,
                      ]}
                      hint={t("device.wakeFromHint")}
                    />
                  </>
                )}
              </>
            )}
            {provider === "gcp" && (
              <>
                <TextField
                  label={t("add.project")}
                  value={project}
                  onChange={setProject}
                />
                <TextField
                  label={t("add.zone")}
                  value={zone}
                  onChange={setZone}
                />
                <TextField
                  label={t("add.instance")}
                  value={instance}
                  onChange={setInstance}
                />
                <TextAreaField
                  label={t("add.serviceAccount")}
                  value={credentials}
                  onChange={setCredentials}
                  rows={5}
                  mono
                  hint={t("add.serviceAccountHint")}
                />
              </>
            )}
            {provider === "meross" && (
              <>
                <TextField
                  label={t("add.merossEmail")}
                  value={merossEmail}
                  onChange={setMerossEmail}
                />
                <SecretField
                  label={t("add.merossPassword")}
                  value={merossPassword}
                  onChange={setMerossPassword}
                />
                <TextField
                  label={t("add.deviceIdentifier")}
                  value={deviceId}
                  onChange={setDeviceId}
                  hint={t("add.deviceIdentifierHint")}
                />
                <NumberField
                  label={t("add.channel")}
                  value={channel}
                  onChange={setChannel}
                  min={0}
                  max={32}
                />
                <SelectField<string>
                  label={t("add.merossApiUrl")}
                  value={apiUrl}
                  onChange={setApiUrl}
                  options={MEROSS_API_URLS.map((url) => ({
                    value: url,
                    label: url,
                  }))}
                  hint={t("add.merossApiUrlHint")}
                />
              </>
            )}
          </div>
        </SectionCard>
      </>
    </InlineView>
  );
}
