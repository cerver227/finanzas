# Mis Finanzas: deja la sincronización automática arrancando sola al iniciar sesión y la arranca ahora.
# Para sacarla: borrar "Mis Finanzas - sincronizar.lnk" de la carpeta Inicio (Win+R > shell:startup).
$aqui = Split-Path -Parent $MyInvocation.MyCommand.Path
$pythonw = 'C:\Python314\pythonw.exe'
$script = Join-Path $aqui 'escuchar_finanzas.py'
$inicio = [Environment]::GetFolderPath('Startup')
$lnk = Join-Path $inicio 'Mis Finanzas - sincronizar.lnk'

$sh = New-Object -ComObject WScript.Shell
$a = $sh.CreateShortcut($lnk)
$a.TargetPath = $pythonw
$a.Arguments = '"' + $script + '"'
$a.WorkingDirectory = $aqui
$a.Description = 'Mis Finanzas: pasa al Excel lo que cargas en el celular'
$a.Save()
Write-Host "Acceso directo creado en: $lnk"

Start-Process -FilePath $pythonw -ArgumentList ('"' + $script + '"') -WorkingDirectory $aqui
Start-Sleep -Seconds 8
Get-Content (Join-Path $aqui 'sincronizacion.log') -Tail 6
